import { ServerMsg } from '../../shared/core/Protocol.js';
import { distance2D } from '../../shared/rules/Formulas.js';

/**
 * Authoritative Party & Raid Grouping System + Modular Raid Difficulty Scaling (`normal` | `heroic`).
 * Enforces pending invite verification with expiry, leader-only invite/difficulty authority,
 * mid-encounter difficulty lockout, and data-driven boss scaling from `mobs.json` + `gameplay.json`.
 */
export class PartySystem {
  constructor({ ecs, registry = null, events = null, sendToPlayer, notifyPlayer }) {
    this.ecs = ecs;
    this.registry = registry;
    this.events = events;
    this.sendToPlayer = sendToPlayer;
    this.notifyPlayer = notifyPlayer;
    /** @type {Map<string, { id: string, leaderId: string, members: string[], raidDifficulty: string }>} */
    this._parties = new Map();
    /** @type {Map<string, string>} playerId -> partyId */
    this._playerParty = new Map();
    /** @type {Map<string, Map<string, { partyId: string, fromId: string, expiresAt: number }>>} targetId -> (partyId -> invite) */
    this._invites = new Map();
    this._nextPartyId = 1;
  }

  _getConfig() {
    return this.registry?.gameplay?.party || {
      maxMembers: 5,
      inviteExpiryMs: 45000,
      difficulties: {
        normal: { hpMultiplier: 1.0, attackMultiplier: 1.0, telegraphMultiplier: 1.0, xpMultiplier: 1.0, lootQtyMultiplier: 1 },
        heroic: { hpMultiplier: 1.45, attackMultiplier: 1.45, telegraphMultiplier: 1.45, xpMultiplier: 1.8, lootQtyMultiplier: 2 },
      },
    };
  }

  getPartyForPlayer(playerId) {
    const partyId = this._playerParty.get(playerId);
    return partyId ? this._parties.get(partyId) || null : null;
  }

  areInSameParty(aId, bId) {
    const pA = this._playerParty.get(aId);
    return Boolean(pA && pA === this._playerParty.get(bId));
  }

  getNearbyPartyMembers(playerId, zoneId, x, z, radius = undefined) {
    const shareRadius = radius ?? this.registry?.gameplay?.combat?.partyShareRadius ?? 26;
    const party = this.getPartyForPlayer(playerId);
    if (!party) return [playerId];
    const result = [];
    for (const mid of party.members) {
      const tf = this.ecs.getComponent(mid, 'Transform');
      const combat = this.ecs.getComponent(mid, 'CombatState');
      if (!tf || !combat?.alive || tf.zoneId !== zoneId) continue;
      if (mid === playerId || distance2D(x, z, tf.x, tf.z) <= shareRadius) {
        result.push(mid);
      }
    }
    return result.length ? result : [playerId];
  }

  handleAction(playerId, { mode, targetId = null, partyId = null, difficulty = null } = {}) {
    const now = Date.now();
    const cfg = this._getConfig();
    const maxMembers = cfg.maxMembers ?? 5;

    if (mode === 'create') {
      if (this._playerParty.has(playerId)) return { ok: false, reason: 'Already in a party' };
      const id = `party_${this._nextPartyId++}`;
      const party = { id, leaderId: playerId, members: [playerId], raidDifficulty: 'normal' };
      this._parties.set(id, party);
      this._playerParty.set(playerId, id);
      this.syncParty(id);
      return { ok: true, partyId: id };
    }

    if (mode === 'invite') {
      let party = this.getPartyForPlayer(playerId);
      if (party && party.leaderId !== playerId) {
        this.notifyPlayer?.(playerId, 'Only the party leader can invite players.', 'warn');
        return { ok: false, reason: 'Only the party leader can invite players' };
      }
      if (!targetId || targetId === playerId || !this.ecs.hasComponents(targetId, ['Player'])) {
        return { ok: false, reason: 'Target player not found' };
      }
      if (!party) {
        this.handleAction(playerId, { mode: 'create' });
        party = this.getPartyForPlayer(playerId);
      }
      if (party.members.includes(targetId)) {
        return { ok: false, reason: 'Player is already in your party' };
      }
      if (party.members.length >= maxMembers) {
        this.notifyPlayer?.(playerId, `Party is full (max ${maxMembers}).`, 'warn');
        return { ok: false, reason: `Party is full (max ${maxMembers})` };
      }

      const expiresAt = now + (cfg.inviteExpiryMs ?? 45000);
      let targetInvites = this._invites.get(targetId);
      if (!targetInvites) {
        targetInvites = new Map();
        this._invites.set(targetId, targetInvites);
      }
      targetInvites.set(party.id, { partyId: party.id, fromId: playerId, expiresAt });

      const inviter = this.ecs.getComponent(playerId, 'Player');
      this.sendToPlayer?.(targetId, ServerMsg.PARTY_STATE, {
        inviteFromId: playerId,
        inviteFromName: inviter?.name || 'Adventurer',
        invitePartyId: party.id,
        expiresAt,
      });
      this.notifyPlayer?.(playerId, 'Party invite sent!', 'info');
      return { ok: true, expiresAt };
    }

    if (mode === 'join') {
      this._pruneInvitesForPlayer(playerId, now);
      const targetInvites = this._invites.get(playerId);
      const invite = partyId ? targetInvites?.get(partyId) : null;
      if (!invite || now >= invite.expiresAt) {
        this.notifyPlayer?.(playerId, 'You need a valid party invite to join.', 'warn');
        return { ok: false, reason: 'No valid party invite' };
      }

      const targetParty = this._parties.get(partyId);
      if (!targetParty) {
        targetInvites.delete(partyId);
        return { ok: false, reason: 'Party no longer exists' };
      }
      if (targetParty.members.length >= maxMembers) {
        this.notifyPlayer?.(playerId, `Party is full (max ${maxMembers}).`, 'warn');
        return { ok: false, reason: `Party is full (max ${maxMembers})` };
      }

      targetInvites.delete(partyId);
      if (targetInvites.size === 0) this._invites.delete(playerId);

      this.leaveParty(playerId);
      targetParty.members.push(playerId);
      this._playerParty.set(playerId, targetParty.id);
      this.syncParty(targetParty.id);
      return { ok: true };
    }

    if (mode === 'leave') {
      this.leaveParty(playerId);
      return { ok: true };
    }

    if (mode === 'difficulty') {
      const difficulties = cfg.difficulties || {};
      const nextDiff = typeof difficulty === 'string' && difficulties[difficulty] ? difficulty : null;
      if (!nextDiff) {
        return { ok: false, reason: 'Unknown raid difficulty' };
      }

      let party = this.getPartyForPlayer(playerId);
      if (party && party.leaderId !== playerId) {
        this.notifyPlayer?.(playerId, 'Only the party leader can change Raid Difficulty.', 'warn');
        return { ok: false, reason: 'Not party leader' };
      }
      if (!party) {
        this.handleAction(playerId, { mode: 'create' });
        party = this.getPartyForPlayer(playerId);
      }

      if (this._isRaidBossInCombat(party, now)) {
        this.notifyPlayer?.(
          playerId,
          'Cannot change Raid Difficulty during an active encounter!',
          'warn'
        );
        return { ok: false, reason: 'Boss encounter in progress' };
      }

      party.raidDifficulty = nextDiff;
      this._applyRaidBossScaling(nextDiff);
      this.syncParty(party.id);
      this.notifyPlayer?.(
        playerId,
        `Raid Citadel Difficulty set to ${nextDiff.toUpperCase()}!`,
        'info'
      );
      return { ok: true, raidDifficulty: nextDiff };
    }

    return { ok: false, reason: 'Unknown party action' };
  }

  _isRaidBossInCombat(party, now = Date.now()) {
    const combatLockMs = this.registry?.gameplay?.combat?.combatLockMs ?? 6000;
    const bossZones = new Set();

    for (const mid of this.ecs.query(['Mob', 'CombatState', 'Transform'])) {
      const mob = this.ecs.getComponent(mid, 'Mob');
      if (!mob.isBoss) continue;
      const combat = this.ecs.getComponent(mid, 'CombatState');
      const tf = this.ecs.getComponent(mid, 'Transform');
      if (tf?.zoneId) bossZones.add(tf.zoneId);

      if (!combat.alive) continue;
      if (
        mob.targetId !== null ||
        mob.state === 'chase' ||
        mob.state === 'return' ||
        combat.hp < combat.maxHp ||
        (combat.lastCombatAt && now - combat.lastCombatAt < combatLockMs)
      ) {
        return true;
      }
    }

    if (party) {
      for (const pid of party.members) {
        const pTf = this.ecs.getComponent(pid, 'Transform');
        const pCombat = this.ecs.getComponent(pid, 'CombatState');
        if (
          pTf &&
          bossZones.has(pTf.zoneId) &&
          pCombat?.lastCombatAt &&
          now - pCombat.lastCombatAt < combatLockMs
        ) {
          return true;
        }
      }
    }

    return false;
  }

  _applyRaidBossScaling(difficulty) {
    const cfg = this._getConfig();
    const diffCfg = cfg.difficulties?.[difficulty] || cfg.difficulties?.normal || {
      hpMultiplier: 1.0,
      attackMultiplier: 1.0,
    };

    for (const mid of this.ecs.query(['Mob', 'CombatState'])) {
      const mob = this.ecs.getComponent(mid, 'Mob');
      if (!mob.isBoss) continue;
      const combat = this.ecs.getComponent(mid, 'CombatState');
      const baseDef = this.registry?.mobs?.get(mob.mobId);
      const baseHp = baseDef?.maxHp ?? 1350;
      const baseAtk = baseDef?.attackPower ?? 42;
      const hpRatio = combat.maxHp > 0 ? Math.min(1, Math.max(0, combat.hp / combat.maxHp)) : 1;

      mob.difficulty = difficulty;
      combat.maxHp = Math.round(baseHp * (diffCfg.hpMultiplier ?? 1.0));
      combat.hp = combat.alive ? Math.max(1, Math.round(combat.maxHp * hpRatio)) : 0;
      combat.attackPower = Math.round(baseAtk * (diffCfg.attackMultiplier ?? 1.0));
    }
  }

  _pruneInvitesForPlayer(playerId, now) {
    const map = this._invites.get(playerId);
    if (!map) return;
    for (const [partyId, inv] of map.entries()) {
      if (now >= inv.expiresAt || !this._parties.has(partyId)) {
        map.delete(partyId);
      }
    }
    if (map.size === 0) this._invites.delete(playerId);
  }

  _clearInvitesForParty(partyId) {
    for (const [targetId, map] of this._invites.entries()) {
      map.delete(partyId);
      if (map.size === 0) this._invites.delete(targetId);
    }
  }

  update(now = Date.now()) {
    for (const targetId of [...this._invites.keys()]) {
      this._pruneInvitesForPlayer(targetId, now);
    }
  }

  leaveParty(playerId) {
    const partyId = this._playerParty.get(playerId);
    if (!partyId) return;
    this._playerParty.delete(playerId);
    const party = this._parties.get(partyId);
    if (party) {
      party.members = party.members.filter((id) => id !== playerId);
      if (party.members.length === 0) {
        this._parties.delete(partyId);
        this._clearInvitesForParty(partyId);
      } else {
        if (party.leaderId === playerId) party.leaderId = party.members[0];
        this.syncParty(partyId);
      }
    }
    this.sendToPlayer?.(playerId, ServerMsg.PARTY_STATE, { party: null });
  }

  cleanupPlayer(playerId) {
    this.leaveParty(playerId);
    this._invites.delete(playerId);
    for (const [targetId, map] of this._invites.entries()) {
      for (const [partyId, inv] of map.entries()) {
        if (inv.fromId === playerId) map.delete(partyId);
      }
      if (map.size === 0) this._invites.delete(targetId);
    }
  }

  syncParty(partyId) {
    const party = this._parties.get(partyId);
    if (!party) return;
    const roster = party.members.map((mid) => {
      const p = this.ecs.getComponent(mid, 'Player');
      const tf = this.ecs.getComponent(mid, 'Transform');
      const c = this.ecs.getComponent(mid, 'CombatState');
      return {
        id: mid,
        name: p?.name || 'Ally',
        zoneId: tf?.zoneId || 'oakhaven_city',
        hp: c?.hp || 0,
        maxHp: c?.maxHp || 100,
      };
    });
    for (const mid of party.members) {
      this.sendToPlayer?.(mid, ServerMsg.PARTY_STATE, {
        party: {
          id: party.id,
          leaderId: party.leaderId,
          raidDifficulty: party.raidDifficulty,
          members: roster,
        },
      });
    }
  }
}
