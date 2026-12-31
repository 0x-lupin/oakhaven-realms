import { GameEvents, ServerMsg } from '../../shared/core/Protocol.js';

/**
 * Authoritative Scheduled City Siege & Territory Leaderboard Controller.
 * - Runs automatic data-driven Siege windows (`gameplay.json -> worldEvents.siege.schedule`)
 * - Also supports immediate admin start/stop overrides via `toggleSiege(zoneId)`
 * - Tracks live guild & player PvP scores during active Sieges and awards zone Territory ownership on completion!
 */
export class SiegeScheduler {
  constructor({
    ecs,
    registry,
    zoneManager,
    guildSystem = null,
    events,
    broadcastToZone,
    sendToPlayer,
  }) {
    this.ecs = ecs;
    this.registry = registry;
    this.zoneManager = zoneManager;
    this.guildSystem = guildSystem;
    this.events = events;
    this.broadcastToZone = broadcastToZone;
    this.sendToPlayer = sendToPlayer;

    /** @type {Map<string, any>} zoneId -> active siege state */
    this._activeSieges = new Map();
    this._nextZoneIdx = 0;

    const sched = this._getScheduleConfig();
    const now = Date.now();
    this._nextScheduledAt = sched.enabled ? now + (sched.intervalMs || 1800000) : 0;
    this._announcedNext = false;

    this.events.on(GameEvents.ENTITY_DIED, ({ killerId, victimId, zoneId }) => {
      this._onEntityDied(killerId, victimId, zoneId);
    });
  }

  _getScheduleConfig() {
    return (
      this.registry.gameplay?.worldEvents?.siege?.schedule || {
        enabled: true,
        intervalMs: 1800000,
        durationMs: 300000,
        announceLeadMs: 60000,
        targetZones: ['oakhaven_city', 'ashen_wastes'],
        killScore: 10,
        captureTickScore: 5,
      }
    );
  }

  isSiegeActive(zoneId) {
    return this._activeSieges.has(zoneId);
  }

  getSiegeSummary(zoneId) {
    const active = this._activeSieges.get(zoneId);
    const sched = this._getScheduleConfig();
    const targetZones = (sched.targetZones || ['oakhaven_city']).filter((z) =>
      this.registry.zones.has(z)
    );
    const nextZoneId = targetZones.length
      ? targetZones[this._nextZoneIdx % targetZones.length]
      : 'oakhaven_city';

    if (!active) {
      return {
        zoneId,
        active: false,
        nextScheduledAt: this._nextScheduledAt || null,
        nextZoneId,
        leaderboard: [],
        territories: this.guildSystem?.getTerritoriesSummary() || {},
      };
    }

    const leaderboard = Object.values(active.guildScores)
      .sort((a, b) => b.score - a.score || b.kills - a.kills)
      .slice(0, 8);
    const topPlayers = Object.values(active.playerScores)
      .sort((a, b) => b.score - a.score || b.kills - a.kills)
      .slice(0, 5);

    return {
      zoneId,
      active: true,
      startedAt: active.startedAt,
      endsAt: active.endsAt,
      leaderboard,
      topPlayers,
      territories: this.guildSystem?.getTerritoriesSummary() || {},
    };
  }

  syncSiegeToPlayer(playerId) {
    const tf = this.ecs.getComponent(playerId, 'Transform');
    if (!tf) return;
    this.sendToPlayer?.(playerId, ServerMsg.SIEGE_STATE, this.getSiegeSummary(tf.zoneId));
  }

  startSiege(zoneId, { durationMs = null, now = Date.now() } = {}) {
    const zoneDef = this.registry.zones.get(zoneId);
    if (!zoneDef) return { ok: false, reason: 'Unknown zone' };

    const sched = this._getScheduleConfig();
    const dur = Math.max(1000, Number(durationMs) || sched.durationMs || 300000);
    const siegeRules =
      zoneDef.events?.siege?.rules ||
      this.registry.gameplay?.worldEvents?.siege?.defaultRulesPatch ||
      {};

    const currentTerr = this.zoneManager.getZoneRules(zoneId);
    const applied = this.zoneManager.setZoneRules(zoneId, {
      ...siegeRules,
      factionOwner: currentTerr.factionOwner || zoneDef.rules.factionOwner,
      craftingBonus: siegeRules.craftingBonus ?? zoneDef.rules.craftingBonus,
      _siegeEventActive: true,
    });

    const state = {
      zoneId,
      startedAt: now,
      endsAt: now + dur,
      guildScores: {},
      playerScores: {},
    };
    this._activeSieges.set(zoneId, state);

    this.broadcastToZone?.(zoneId, ServerMsg.CHAT, {
      sender: 'World Event',
      text: `CITY SIEGE DECLARED in ${zoneDef.name}! Open PvP, ${applied?.ipSoftCap || 950} IP Cap, Mounts & Cosmetics Disabled!`,
      system: true,
      ts: now,
    });
    this.broadcastToZone?.(zoneId, ServerMsg.SIEGE_STATE, this.getSiegeSummary(zoneId));
    return { ok: true, active: true, endsAt: state.endsAt };
  }

  async endSiege(zoneId, { now = Date.now() } = {}) {
    const zoneDef = this.registry.zones.get(zoneId);
    if (!zoneDef) return { ok: false, reason: 'Unknown zone' };

    const active = this._activeSieges.get(zoneId);
    this._activeSieges.delete(zoneId);

    this.zoneManager.resetZoneRules(zoneId);
    this.guildSystem?.restoreTerritories();

    let winnerGuild = null;
    if (active) {
      const sortedGuilds = Object.values(active.guildScores).sort(
        (a, b) => b.score - a.score || b.kills - a.kills
      );
      const top = sortedGuilds[0];
      if (top && top.score > 0 && this.guildSystem) {
        const guildDoc = this.guildSystem.worldState?.state?.guilds?.[top.guildId];
        if (guildDoc) {
          winnerGuild = guildDoc;
          await this.guildSystem.setTerritoryOwner(zoneId, guildDoc, 'City Siege Victory');
        }
      }
    }

    const msg = winnerGuild
      ? `Siege ended in ${zoneDef.name}! Guild [${winnerGuild.tag}] ${winnerGuild.name} claimed territory control!`
      : `Peace restored in ${zoneDef.name}! Normal zone rules active.`;

    this.broadcastToZone?.(zoneId, ServerMsg.CHAT, {
      sender: 'World Event',
      text: msg,
      system: true,
      ts: now,
    });
    this.broadcastToZone?.(zoneId, ServerMsg.SIEGE_STATE, this.getSiegeSummary(zoneId));
    return { ok: true, active: false, winnerGuildId: winnerGuild?.id || null };
  }

  async toggleSiege(zoneId, now = Date.now()) {
    const current = this.zoneManager.getZoneRules(zoneId);
    if (this._activeSieges.has(zoneId) || current._siegeEventActive === true) {
      return this.endSiege(zoneId, { now });
    }
    return this.startSiege(zoneId, { now });
  }

  _onEntityDied(killerId, victimId, zoneId) {
    const active = this._activeSieges.get(zoneId);
    if (!active) return;
    if (
      !killerId ||
      killerId === victimId ||
      !this.ecs.hasComponents(killerId, ['Player']) ||
      !this.ecs.hasComponents(victimId, ['Player'])
    ) {
      return;
    }

    const sched = this._getScheduleConfig();
    const pts = Math.max(1, Number(sched.killScore) || 10);
    const killer = this.ecs.getComponent(killerId, 'Player');
    const pKey = killer.uid || killer.token || killerId;

    if (!active.playerScores[pKey]) {
      active.playerScores[pKey] = {
        playerId: killerId,
        name: killer.name,
        score: 0,
        kills: 0,
      };
    }
    active.playerScores[pKey].score += pts;
    active.playerScores[pKey].kills += 1;

    const guild = this.guildSystem?.getGuildForPlayer(killerId);
    if (guild) {
      if (!active.guildScores[guild.id]) {
        active.guildScores[guild.id] = {
          guildId: guild.id,
          name: guild.name,
          tag: guild.tag,
          score: 0,
          kills: 0,
        };
      }
      active.guildScores[guild.id].score += pts;
      active.guildScores[guild.id].kills += 1;
    }

    this.broadcastToZone?.(zoneId, ServerMsg.SIEGE_STATE, this.getSiegeSummary(zoneId));
  }

  update(now = Date.now()) {
    // 1. Finish expired active sieges
    for (const [zoneId, active] of [...this._activeSieges.entries()]) {
      if (now >= active.endsAt) {
        this.endSiege(zoneId, { now });
      }
    }

    // 2. Drive automated scheduled siege rotation
    const sched = this._getScheduleConfig();
    if (!sched.enabled || !this._nextScheduledAt) return;
    const targetZones = (sched.targetZones || ['oakhaven_city']).filter((z) =>
      this.registry.zones.has(z)
    );
    if (targetZones.length === 0) return;

    const nextZoneId = targetZones[this._nextZoneIdx % targetZones.length];
    const leadMs = Math.max(5000, Number(sched.announceLeadMs) || 60000);

    if (!this._announcedNext && now >= this._nextScheduledAt - leadMs && now < this._nextScheduledAt) {
      this._announcedNext = true;
      const zDef = this.registry.zones.get(nextZoneId);
      this.broadcastToZone?.(nextZoneId, ServerMsg.CHAT, {
        sender: 'World Event',
        text: `WAR HORN: A scheduled Territory Siege in ${zDef?.name || nextZoneId} begins in ${Math.ceil(leadMs / 1000)}s!`,
        system: true,
        ts: now,
      });
    }

    if (now >= this._nextScheduledAt) {
      this._nextZoneIdx = (this._nextZoneIdx + 1) % targetZones.length;
      this._nextScheduledAt = now + Math.max(30000, Number(sched.intervalMs) || 1800000);
      this._announcedNext = false;
      if (!this._activeSieges.has(nextZoneId)) {
        this.startSiege(nextZoneId, { durationMs: sched.durationMs, now });
      }
    }
  }
}
