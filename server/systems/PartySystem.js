import { ServerMsg } from '../../shared/core/Protocol.js';
import { distance2D } from '../../shared/rules/Formulas.js';

/**
 * Party & Raid Grouping System + Modular Raid Difficulty Scaling (`normal` | `heroic`).
 */
export class PartySystem {
  constructor({ ecs, sendToPlayer, notifyPlayer }) {
    this.ecs = ecs;
    this.sendToPlayer = sendToPlayer;
    this.notifyPlayer = notifyPlayer;
    /** @type {Map<string, { id: string, leaderId: string, members: string[], raidDifficulty: 'normal'|'heroic' }>} */
    this._parties = new Map();
    /** @type {Map<string, string>} playerId -> partyId */
    this._playerParty = new Map();
    this._nextPartyId = 1;
  }

  getPartyForPlayer(playerId) {
    const partyId = this._playerParty.get(playerId);
    return partyId ? this._parties.get(partyId) || null : null;
  }

  areInSameParty(aId, bId) {
    const pA = this._playerParty.get(aId);
    return Boolean(pA && pA === this._playerParty.get(bId));
  }

  getNearbyPartyMembers(playerId, zoneId, x, z, radius = 26) {
    const party = this.getPartyForPlayer(playerId);
    if (!party) return [playerId];
    const result = [];
    for (const mid of party.members) {
      const tf = this.ecs.getComponent(mid, 'Transform');
      const combat = this.ecs.getComponent(mid, 'CombatState');
      if (!tf || !combat?.alive || tf.zoneId !== zoneId) continue;
      if (mid === playerId || distance2D(x, z, tf.x, tf.z) <= radius) {
        result.push(mid);
      }
    }
    return result.length ? result : [playerId];
  }

  handleAction(playerId, { mode, targetId = null, partyId = null, difficulty = null } = {}) {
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
      if (!party) {
        this.handleAction(playerId, { mode: 'create' });
        party = this.getPartyForPlayer(playerId);
      }
      if (!targetId || !this.ecs.hasComponents(targetId, ['Player'])) {
        return { ok: false, reason: 'Target player not found' };
      }
      const inviter = this.ecs.getComponent(playerId, 'Player');
      this.sendToPlayer?.(targetId, ServerMsg.PARTY_STATE, {
        inviteFromId: playerId,
        inviteFromName: inviter?.name || 'Adventurer',
        invitePartyId: party.id,
      });
      this.notifyPlayer?.(playerId, 'Party invite sent!', 'info');
      return { ok: true };
    }

    if (mode === 'join') {
      const targetParty = this._parties.get(partyId);
      if (!targetParty) return { ok: false, reason: 'Party no longer exists' };
      if (targetParty.members.length >= 5) return { ok: false, reason: 'Party is full (max 5)' };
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
      let party = this.getPartyForPlayer(playerId);
      if (!party) {
        this.handleAction(playerId, { mode: 'create' });
        party = this.getPartyForPlayer(playerId);
      }
      const nextDiff = difficulty === 'heroic' ? 'heroic' : 'normal';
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

  _applyRaidBossScaling(difficulty) {
    for (const mid of this.ecs.query(['Mob', 'CombatState'])) {
      const mob = this.ecs.getComponent(mid, 'Mob');
      if (!mob.isBoss) continue;
      const combat = this.ecs.getComponent(mid, 'CombatState');
      mob.difficulty = difficulty;
      const mult = difficulty === 'heroic' ? 1.45 : 1.0;
      combat.maxHp = Math.round(1350 * mult);
      combat.hp = combat.maxHp;
      combat.attackPower = Math.round(42 * mult);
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
      } else {
        if (party.leaderId === playerId) party.leaderId = party.members[0];
        this.syncParty(partyId);
      }
    }
    this.sendToPlayer?.(playerId, ServerMsg.PARTY_STATE, { party: null });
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
