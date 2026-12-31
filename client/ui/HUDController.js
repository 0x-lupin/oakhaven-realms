import { ClientMsg, ServerMsg } from 'shared/core/Protocol.js';
import {
  computeCraftingReturnRate,
  distance2D,
  fromNoteItemId,
  getBaseItemId,
  getItemQuality,
  isNoteItemId,
  xpProgress,
} from 'shared/rules/Formulas.js';
import { EQUIP_SLOTS } from 'shared/rules/LoadoutResolver.js';

const HOTKEY_LABELS = ['1·Q', '2·E', '3·R', '4·F', '5·C', '6·V'];

const SLOT_LABELS = {
  mainHand: 'Main Hand',
  offHand: 'Off-Hand',
  head: 'Headgear',
  chest: 'Chest Armor',
  legs: 'Greaves / Boots',
  cape: 'Cloak / Cape',
  bag: 'Hauling Bag',
  mount: 'Mount',
  tool: 'Gathering Tool',
};

/**
 * Data-driven HUD Controller.
 * Renders equipment-driven skill hotbar, vitals, encumbrance, paperdoll gear + cosmetics,
 * skill XP meters, station crafting with live RRR, location-keyed city banks + bank notes,
 * regional player auction house, guilds & shared vaults, live siege scoreboard, caravan contracts,
 * P2P trade dialog, and zone/party controls.
 */
export class HUDController {
  constructor({ registry, events, network, entityRenderer, firebase = null, audio = null }) {
    this.registry = registry;
    this.events = events;
    this.network = network;
    this.entityRenderer = entityRenderer;
    this.firebase = firebase;
    this.audio = audio;

    this.state = null;
    this.partyState = null;
    this.tradeState = null;
    this.marketState = null;
    this.guildState = null;
    this.siegeState = null;
    this.authUser = null;
    this.journalData = { myNotes: [], publicNotes: [], characterDoc: null };
    this.activeTab = 'gear';
    this.activeNpcId = null;
    this._hotbarSignature = '';
    this._hotbarSlotRefs = [];
    this._lastPromptKey = null;
    this._gatherBarVisible = false;
    this._lastGatherLabel = '';
    this._lastGatherPct = '';
    this._promptEls = null;
    this._gatherEls = null;
    this._marketOrderSide = 'sell';

    this._initDialogLightDismissFallback();
    this._bindDomControls();
    this._bindNetworkEvents();
  }

  _initDialogLightDismissFallback() {
    // Progressive enhancement fallback for <dialog closedby="any"> per Modern Web Guidance
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (e, dialog) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
        let pressedOutside = false;
        dialog.addEventListener('pointerdown', (e) => {
          pressedOutside = outside(e, dialog);
        });
        dialog.addEventListener('pointerup', (e) => {
          if (pressedOutside && outside(e, dialog)) dialog.close();
        });
      }
    }
  }

  _initToolbarRovingTabindex() {
    // Roving-tabindex fallback when native `focusgroup` is absent per Modern Web Guidance
    if ('focusGroup' in HTMLElement.prototype) return;
    const bar = document.getElementById('skill-hotbar');
    if (!bar) return;
    const getItems = () => [...bar.querySelectorAll('button.slot-btn')];
    const items = getItems();
    items.forEach((b, i) => {
      b.tabIndex = i === 0 ? 0 : -1;
    });
    if (this._toolbarRovingBound) return;
    this._toolbarRovingBound = true;

    bar.addEventListener('focusin', ({ target }) => {
      const cur = getItems();
      if (cur.includes(target)) {
        cur.forEach((b) => {
          b.tabIndex = b === target ? 0 : -1;
        });
      }
    });

    bar.addEventListener('keydown', (e) => {
      const cur = getItems();
      const idx = cur.indexOf(document.activeElement);
      if (idx < 0) return;
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % cur.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + cur.length) % cur.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = cur.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        cur[nextIdx]?.focus();
      }
    });
  }

  _bindDomControls() {
    document.getElementById('btn-action-mount')?.addEventListener('click', () => {
      this.network.send(ClientMsg.TOGGLE_MOUNT, {});
    });

    document.getElementById('btn-action-interact')?.addEventListener('click', () => {
      this.events.emit('input:interact_nearest');
    });

    document.getElementById('btn-open-gear')?.addEventListener('click', () => {
      this.toggleDrawer('gear');
    });

    document.getElementById('btn-open-skills')?.addEventListener('click', () => {
      this.toggleDrawer('skills');
    });

    document.getElementById('btn-open-travel')?.addEventListener('click', () => {
      this.toggleDrawer('travel');
    });

    document.getElementById('btn-open-market')?.addEventListener('click', () => {
      this.toggleDrawer('market');
    });

    document.getElementById('btn-open-guild')?.addEventListener('click', () => {
      this.toggleDrawer('guild');
    });

    document.getElementById('btn-open-party')?.addEventListener('click', () => {
      this.toggleDrawer('travel');
    });

    document.getElementById('btn-toggle-audio')?.addEventListener('click', (e) => {
      const btn = e.currentTarget;
      const muted = this.audio ? this.audio.toggleMute() : false;
      btn.setAttribute('aria-pressed', muted ? 'true' : 'false');
      btn.textContent = muted ? '🔇 Muted' : '🔊 SFX';
    });

    document.getElementById('btn-toggle-siege')?.addEventListener('click', () => {
      this.network.send(ClientMsg.TOGGLE_SIEGE, {});
    });

    document.getElementById('btn-open-journal')?.addEventListener('click', () => {
      this.toggleDrawer('journal');
    });

    document.getElementById('btn-google-signin')?.addEventListener('click', async () => {
      if (!this.firebase) return;
      const res = await this.firebase.signInWithGoogle();
      if (!res.ok && !res.redirecting && res.error) {
        this.showToast(res.error, 'warn');
      }
    });

    document.getElementById('btn-save-character')?.addEventListener('click', async () => {
      if (!this.firebase) return;
      let idToken = await this.firebase.getIdToken();
      if (!idToken) {
        const res = await this.firebase.signInWithGoogle();
        if (!res.ok) {
          if (!res.redirecting && res.error) this.showToast(res.error, 'warn');
          return;
        }
        idToken = res.idToken;
      }
      if (idToken) {
        this.network.send(ClientMsg.AUTH_LINK, { idToken, saveCurrent: true });
      }
    });

    document.getElementById('btn-signout')?.addEventListener('click', async () => {
      if (!this.firebase) return;
      await this.firebase.signOutUser();
      this.showToast('Signed out.', 'info');
    });

    document.getElementById('btn-drawer-close')?.addEventListener('click', () => {
      this.closeDrawer();
    });

    document.querySelectorAll('#drawer-tabs .tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.openDrawer(btn.dataset.tab);
      });
    });

    document.getElementById('btn-nearby-open')?.addEventListener('click', () => {
      if (this._nearestNpcId) {
        this.openNpcStation(this._nearestNpcId);
      } else if (this._nearestLootBagId) {
        this.network.send(ClientMsg.INTERACT, { entityId: this._nearestLootBagId });
      } else if (this._nearestPortalZoneId) {
        this.network.send(ClientMsg.CHANGE_ZONE, { zoneId: this._nearestPortalZoneId });
      } else {
        this.events.emit('input:interact_nearest');
      }
    });

    document.getElementById('btn-target-clear')?.addEventListener('click', () => {
      this.entityRenderer.selectedTargetId = null;
      this.updateTargetFrame(null);
    });

    document.getElementById('btn-target-trade')?.addEventListener('click', () => {
      if (this.entityRenderer.selectedTargetId) {
        this.network.send(ClientMsg.TRADE_ACTION, {
          mode: 'request',
          targetId: this.entityRenderer.selectedTargetId,
        });
      }
    });

    document.getElementById('btn-target-invite')?.addEventListener('click', () => {
      if (this.entityRenderer.selectedTargetId) {
        this.network.send(ClientMsg.PARTY_ACTION, {
          mode: 'invite',
          targetId: this.entityRenderer.selectedTargetId,
        });
      }
    });

    document.getElementById('btn-target-guild-invite')?.addEventListener('click', () => {
      if (this.entityRenderer.selectedTargetId) {
        this.network.send(ClientMsg.GUILD_ACTION, {
          mode: 'invite',
          targetId: this.entityRenderer.selectedTargetId,
        });
      }
    });

    document.getElementById('btn-toggle-chat')?.addEventListener('click', () => {
      document.getElementById('chat-dock')?.classList.toggle('is-collapsed');
    });

    document.getElementById('chat-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = document.getElementById('chat-input');
      if (!input) return;
      const text = input.value.trim();
      if (text) {
        this.network.send(ClientMsg.CHAT, { text });
        input.value = '';
      }
      input.blur();
    });

    document.getElementById('trade-dialog')?.addEventListener('close', () => {
      const dialog = document.getElementById('trade-dialog');
      dialog.returnValue = '';
      if (this.tradeState?.active) {
        this.network.send(ClientMsg.TRADE_ACTION, { mode: 'cancel' });
      }
    });

    this.events.on('ui:toggle_drawer', ({ tab }) => this.toggleDrawer(tab));
    this.events.on('ui:toggle_travel', () => this.toggleDrawer('travel'));
  }

  _bindNetworkEvents() {
    this.events.on('auth:changed', ({ user }) => {
      this.authUser = user || null;
      this._renderAuthToolbar();
      if (!document.getElementById('side-drawer').hidden && this.activeTab === 'journal') {
        this.renderDrawerContent();
      }
    });

    this.events.on('auth:popup_fallback', ({ url }) => {
      const wrap = document.getElementById('auth-popup-fallback');
      const anchor = document.getElementById('auth-fallback-anchor');
      if (wrap && anchor) {
        anchor.href = url;
        wrap.hidden = false;
      }
    });

    this.events.on('journal:updated', (data) => {
      this.journalData = data;
      if (!document.getElementById('side-drawer').hidden && this.activeTab === 'journal') {
        this.renderDrawerContent();
      }
    });

    this.events.on('net:status', ({ connected, transport }) => {
      const el = document.getElementById('hud-ping');
      if (!el) return;
      if (!connected) {
        el.textContent = transport === 'connecting' ? 'Connecting...' : 'Reconnecting...';
        el.title = 'Connecting to authoritative realm server';
        return;
      }
      if (transport === 'http') {
        el.textContent = `${this.network.rttMs || 20} ms · HTTP`;
        el.title = 'Connected via HTTP RPC proxy fallback';
      } else {
        el.textContent = `${this.network.rttMs || 12} ms`;
        el.title = 'Connected via WebSocket';
      }
    });

    this.events.on('net:rtt', ({ rttMs, transport }) => {
      const el = document.getElementById('hud-ping');
      if (!el) return;
      el.textContent = transport === 'http' ? `${rttMs} ms · HTTP` : `${rttMs} ms`;
    });

    this.events.on(ServerMsg.TOAST, ({ message, tone }) => {
      this.showToast(message, tone);
    });

    this.events.on(ServerMsg.CHAT, (msg) => {
      this._appendChatLine(msg);
    });

    this.events.on(ServerMsg.PARTY_STATE, (payload) => {
      if (payload.invitePartyId) {
        this.partyInvite = payload;
        this.showToast(`${payload.inviteFromName} invited you to a party! Open Party tab to join.`, 'info');
      }
      if ('party' in payload) {
        this.partyState = payload.party;
      }
      if (!document.getElementById('side-drawer').hidden && this.activeTab === 'travel') {
        this.renderDrawerContent();
      }
    });

    this.events.on(ServerMsg.TRADE_STATE, (payload) => {
      this.tradeState = payload;
      const dialog = document.getElementById('trade-dialog');
      const inviteBanner = document.getElementById('trade-invite-banner');

      if (payload.pending && payload.incoming) {
        if (inviteBanner) {
          inviteBanner.innerHTML = `
            <div class="target-top">
              <strong>Trade Request</strong>
              <span class="target-sub">${this._esc(payload.fromName || 'Adventurer')}</span>
            </div>
            <div class="target-actions">
              <button type="button" id="btn-trade-accept" class="btn-primary-sm">Accept</button>
              <button type="button" id="btn-trade-decline" class="btn-chip">Decline</button>
            </div>
          `;
          inviteBanner.hidden = false;
          inviteBanner.querySelector('#btn-trade-accept')?.addEventListener('click', () => {
            this.network.send(ClientMsg.TRADE_ACTION, {
              mode: 'accept',
              tradeId: payload.tradeId,
            });
          });
          inviteBanner.querySelector('#btn-trade-decline')?.addEventListener('click', () => {
            this.network.send(ClientMsg.TRADE_ACTION, {
              mode: 'decline',
              tradeId: payload.tradeId,
            });
          });
        }
        return;
      }

      if (payload.active) {
        if (inviteBanner) inviteBanner.hidden = true;
        if (dialog && !dialog.open) dialog.showModal();
        this._renderTradeDialog();
        return;
      }

      if (!payload.pending) {
        if (inviteBanner) inviteBanner.hidden = true;
        if (dialog?.open) dialog.close();
      }
    });

    this.events.on(ServerMsg.MARKET_STATE, (payload) => {
      this.marketState = payload;
      if (!document.getElementById('side-drawer').hidden && this.activeTab === 'market') {
        this.renderDrawerContent();
      }
    });

    this.events.on(ServerMsg.GUILD_STATE, (payload) => {
      this.guildState = payload;
      this._renderVitalsAndZone();
      if (!document.getElementById('side-drawer').hidden && (this.activeTab === 'guild' || this.activeTab === 'market')) {
        this.renderDrawerContent();
      }
    });

    this.events.on(ServerMsg.SIEGE_STATE, (payload) => {
      this.siegeState = payload;
      this._renderSiegeBanner();
      if (!document.getElementById('side-drawer').hidden && this.activeTab === 'guild') {
        this.renderDrawerContent();
      }
    });
  }

  onWelcome(welcome) {
    this._appendChatLine({
      system: true,
      sender: 'Guide',
      text: `Welcome, ${welcome.name}! Scroll wheel (or pinch) zooms all the way into 1st-Person. Press I to swap weapons & reshape your skills!`,
    });
  }

  onPrivateState(state) {
    this.state = state;
    this._renderVitalsAndZone();
    this._renderHotbar();
    if (!document.getElementById('side-drawer').hidden) {
      this.renderDrawerContent();
    }
  }

  onWorldEntitiesUpdated() {
    // Refresh active target frame HP & check nearby NPC / LootBag / Portal prompts
    if (this.entityRenderer.selectedTargetId) {
      const rec = this.entityRenderer.actors.get(this.entityRenderer.selectedTargetId);
      this.updateTargetFrame(rec ? rec.data : null);
    }

    const pos = this.entityRenderer.getLocalPlayerPosition();
    let nearNpc = null;
    let bestNpcDist = 4.9;
    let nearBag = null;
    let bestBagDist = this.registry.gameplay?.lootBag?.interactRange ?? 4.2;

    for (const rec of this.entityRenderer.actors.values()) {
      const d = distance2D(pos.x, pos.z, rec.root.position.x, rec.root.position.z);
      if (rec.kind === 'npc' && d <= bestNpcDist) {
        bestNpcDist = d;
        nearNpc = rec.data;
      } else if (rec.kind === 'lootbag' && d <= bestBagDist) {
        bestBagDist = d;
        nearBag = rec.data;
      }
    }

    let nearPortal = null;
    const zoneDef = this.state?.zoneId ? this.registry.zones.get(this.state.zoneId) : null;
    const defaultPortalRadius = this.registry.gameplay?.travel?.portalInteractRadius ?? 4.8;
    for (const portal of zoneDef?.portals || []) {
      const d = distance2D(pos.x, pos.z, portal.x, portal.z);
      if (d <= (portal.radius || defaultPortalRadius)) {
        nearPortal = portal;
        break;
      }
    }

    if (!this._promptEls) {
      this._promptEls = {
        banner: document.getElementById('nearby-prompt'),
        promptText: document.getElementById('nearby-prompt-text'),
        promptBtn: document.getElementById('btn-nearby-open'),
      };
    }
    const { banner, promptText, promptBtn } = this._promptEls;
    this._nearestNpcId = null;
    this._nearestLootBagId = null;
    this._nearestPortalZoneId = null;

    let promptKey = 'none';
    if (nearBag) {
      this._nearestLootBagId = nearBag.id;
      promptKey = `bag:${nearBag.id}:${nearBag.silver || 0}:${nearBag.itemCount || 0}`;
    } else if (nearNpc) {
      this._nearestNpcId = nearNpc.npcId;
      promptKey = `npc:${nearNpc.npcId}`;
    } else if (nearPortal) {
      this._nearestPortalZoneId = nearPortal.targetZoneId;
      promptKey = `portal:${nearPortal.targetZoneId}`;
    }

    if (promptKey === this._lastPromptKey) return;
    this._lastPromptKey = promptKey;

    if (nearBag) {
      promptText.textContent = `${nearBag.name} • ${nearBag.silver || 0} Ag, ${nearBag.itemCount || 0} items`;
      if (promptBtn) promptBtn.innerHTML = `Claim Loot <kbd>Space</kbd>`;
      banner.hidden = false;
    } else if (nearNpc) {
      promptText.textContent = `${nearNpc.name} • ${nearNpc.title || nearNpc.role}`;
      if (promptBtn) promptBtn.innerHTML = `Open Station <kbd>Space</kbd>`;
      banner.hidden = false;
    } else if (nearPortal) {
      const destName = this.registry.zones.get(nearPortal.targetZoneId)?.name || nearPortal.targetZoneId;
      promptText.textContent = `${nearPortal.name} • Travel to ${destName}`;
      if (promptBtn) promptBtn.innerHTML = `Cross Gate <kbd>Space</kbd>`;
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }
  }

  setFirstPersonIndicator(isFp) {
    const reticle = document.getElementById('first-person-reticle');
    if (reticle) reticle.hidden = !isFp;
  }

  _renderVitalsAndZone() {
    const s = this.state;
    if (!s) return;

    const guildPrefix = s.guildTag ? `[${s.guildTag}] ` : '';
    document.getElementById('hud-player-name').textContent = `${guildPrefix}${s.name}`;
    const rawIp = s.loadout?.rawIp || 700;
    const effIp = s.loadout?.effectiveIp || rawIp;
    const ipEl = document.getElementById('hud-ip-badge');
    ipEl.textContent = effIp < rawIp ? `${effIp} IP (Cap)` : `${effIp} IP`;

    document.getElementById('hud-silver-badge').textContent = `${s.inventory?.silver ?? 0} Ag`;

    const hpPct = Math.max(0, Math.min(100, (s.hp / Math.max(1, s.maxHp)) * 100));
    document.getElementById('hud-hp-fill').style.width = `${hpPct.toFixed(1)}%`;
    document.getElementById('hud-hp-text').textContent = `${s.hp} / ${s.maxHp}`;

    const enPct = Math.max(0, Math.min(100, (s.energy / Math.max(1, s.maxEnergy)) * 100));
    document.getElementById('hud-energy-fill').style.width = `${enPct.toFixed(1)}%`;
    document.getElementById('hud-energy-text').textContent = `${s.energy} / ${s.maxEnergy}`;

    const curW = s.inventory?.currentWeight ?? 0;
    const capW = s.loadout?.effectiveCarryCapacity ?? 50;
    const weightEl = document.getElementById('hud-weight-pill');
    weightEl.textContent = `${curW.toFixed(1)} / ${capW} kg`;
    weightEl.classList.toggle('overweight', curW > capW);

    const mountPill = document.getElementById('hud-mount-pill');
    const mountBtn = document.getElementById('btn-action-mount');
    const mountDef = s.equipment?.mount ? this.registry.items.get(getBaseItemId(s.equipment.mount)) : null;
    if (mountBtn) {
      mountBtn.setAttribute('aria-pressed', s.mounted ? 'true' : 'false');
      document.getElementById('mount-btn-icon').textContent = mountDef?.icon || '🐂';
    }
    if (s.mounted && mountDef) {
      mountPill.hidden = false;
      mountPill.textContent =
        mountDef.activeCarryCapacity > 0
          ? `${mountDef.name} (+${mountDef.activeCarryCapacity} kg Active)`
          : `${mountDef.name} Mounted`;
    } else {
      mountPill.hidden = true;
    }

    // Active buffs & debuffs
    const statusStrip = document.getElementById('hud-status-list');
    statusStrip.innerHTML = (s.statuses || [])
      .map((st) => {
        const isDebuff = st.kind === 'dot' || st.kind === 'stun' || st.kind === 'slow';
        return `<span class="status-chip ${isDebuff ? 'debuff' : ''}">${this._esc(st.statusId.replace(/_/g, ' '))}</span>`;
      })
      .join('');

    // Caravan contract banner
    const caravanBanner = document.getElementById('caravan-banner');
    if (s.caravanContract) {
      caravanBanner.hidden = false;
      const destZoneName =
        this.registry.zones.get(s.caravanContract.destZoneId)?.name || 'Whispering Wilds Outpost';
      document.getElementById('caravan-banner-text').textContent =
        `Active Caravan: Ride through Caravan Gate to haul ${s.caravanContract.name} -> ${destZoneName} (+${s.caravanContract.rewardSilver} Ag)`;
    } else {
      caravanBanner.hidden = true;
    }

    // Zone card & live composable rules
    const zoneDef = this.registry.zones.get(s.zoneId);
    const rules = s.zoneRules || zoneDef?.rules || {};
    document.getElementById('hud-zone-name').textContent = zoneDef?.name || s.zoneId;

    const rrrPct = Math.round(computeCraftingReturnRate(rules.craftingBonus || 0) * 100);
    const ruleTags = [];
    if (rules.factionOwner) ruleTags.push(`Held by ${rules.factionOwner}`);
    if (rrrPct > 0) ruleTags.push(`${rrrPct}% Craft RRR`);
    if (rules.ipSoftCap > 0) ruleTags.push(`${rules.ipSoftCap} IP Cap`);
    if (rules.deathRule === 'full_loot') ruleTags.push('FULL LOOT');
    if (rules.allowCosmeticOverrides === false) ruleTags.push('Real Gear');
    if (rules.allowMounts === false) ruleTags.push('No Mounts');
    document.getElementById('hud-zone-sub').textContent =
      ruleTags.join(' • ') || zoneDef?.subtitle || '';

    const pvpBadge = document.getElementById('hud-pvp-badge');
    const mode = (rules.pvpMode || 'safe').toUpperCase();
    pvpBadge.textContent = mode;
    pvpBadge.className =
      'badge ' +
      (mode === 'SAFE' ? 'badge-safe' : mode === 'FLAGGED' ? 'badge-flagged' : 'badge-pvp');

    const siegeBtn = document.getElementById('btn-toggle-siege');
    if (siegeBtn) {
      siegeBtn.hidden = !s.isAdmin;
      siegeBtn.textContent = rules._siegeEventActive ? 'End Siege' : 'Siege Event';
    }
  }

  _renderSiegeBanner() {
    const banner = document.getElementById('siege-banner');
    if (!banner) return;
    const sg = this.siegeState;
    if (!sg?.active) {
      banner.hidden = true;
      return;
    }
    const remSec = Math.max(0, Math.ceil(((sg.endsAt || 0) - Date.now()) / 1000));
    const mins = Math.floor(remSec / 60);
    const secs = String(remSec % 60).padStart(2, '0');
    const zName = this.registry.zones.get(sg.zoneId)?.name || sg.zoneId;
    const topGuilds = (sg.leaderboard || []).slice(0, 3);
    const scoresHtml = topGuilds.length
      ? topGuilds
          .map(
            (g, i) =>
              `<span class="badge ${i === 0 ? 'badge-gold' : 'badge-coin'}">#${i + 1} [${this._esc(g.tag)}] ${this._esc(g.name)}: ${g.score} pts (${g.kills}K)</span>`
          )
          .join('')
      : `<span class="badge badge-coin">Claim guild PvP kills to conquer ${this._esc(zName)}!</span>`;

    banner.innerHTML = `
      <div class="siege-head">
        <span>⚔️ TERRITORY SIEGE: ${this._esc(zName)}</span>
        <span class="badge badge-pvp">${mins}:${secs}</span>
      </div>
      <div class="siege-scores">${scoresHtml}</div>
    `;
    banner.hidden = false;
  }

  _renderHotbar() {
    const hotbar = this.state?.loadout?.hotbar || [];
    const sig = hotbar.join('|');
    if (sig === this._hotbarSignature) return;
    this._hotbarSignature = sig;

    const container = document.getElementById('hotbar-skill-slots');
    container.innerHTML = '';
    this._hotbarSlotRefs = [];

    hotbar.forEach((skillId, idx) => {
      const skill = skillId ? this.registry.skills.get(skillId) : null;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'slot-btn';
      btn.id = `hotbar-btn-${idx}`;
      btn.dataset.skillId = skillId || '';

      if (!skill) {
        btn.setAttribute('aria-disabled', 'true');
        btn.setAttribute('aria-label', `Empty skill slot ${idx + 1}`);
        btn.title = `Equip gear in this slot to unlock an ability`;
        btn.innerHTML = `
          <span class="slot-key">${HOTKEY_LABELS[idx]}</span>
          <span class="slot-icon">·</span>
          <span class="slot-caption">Empty</span>
        `;
      } else {
        btn.setAttribute('aria-label', `${skill.name} (${HOTKEY_LABELS[idx]})`);
        btn.title = `${skill.name} [${skill.delivery}] — ${skill.description} (${skill.energyCost || 0} Energy, ${(skill.cooldownMs / 1000).toFixed(1)}s CD)`;
        btn.innerHTML = `
          <span class="slot-key">${HOTKEY_LABELS[idx]}</span>
          <span class="slot-icon">${skill.icon || '⚔️'}</span>
          <span class="slot-caption">${this._esc(skill.name.split(' ')[0])}</span>
          <div class="slot-cd-overlay"></div>
          <div class="slot-cd-text"></div>
        `;
        btn.addEventListener('click', () => {
          if (btn.getAttribute('aria-disabled') === 'true') return;
          this.events.emit('input:hotbar_slot', { slotIndex: idx });
        });
        this._hotbarSlotRefs.push({
          skillId,
          cooldownMs: Math.max(1, skill.cooldownMs),
          overlay: btn.querySelector('.slot-cd-overlay'),
          label: btn.querySelector('.slot-cd-text'),
          active: false,
          lastPct: '',
          lastTxt: '',
        });
      }
      container.appendChild(btn);
    });

    this._initToolbarRovingTabindex();
  }

  tickCooldowns() {
    if (!this.state) return;
    const now = Date.now();
    const cds = this.state.cooldowns || {};

    for (let i = 0; i < this._hotbarSlotRefs.length; i++) {
      const slot = this._hotbarSlotRefs[i];
      const readyAt = cds[slot.skillId] || 0;
      if (readyAt > now) {
        const rem = readyAt - now;
        const pct = `${Math.min(100, (rem / slot.cooldownMs) * 100).toFixed(1)}%`;
        const txt = (rem / 1000).toFixed(1);
        if (pct !== slot.lastPct) {
          slot.overlay.style.height = pct;
          slot.lastPct = pct;
        }
        if (txt !== slot.lastTxt) {
          slot.label.textContent = txt;
          slot.lastTxt = txt;
        }
        slot.active = true;
      } else if (slot.active) {
        slot.overlay.style.height = '0%';
        slot.label.textContent = '';
        slot.lastPct = '0%';
        slot.lastTxt = '';
        slot.active = false;
      }
    }

    // Gathering progress bar (cached DOM refs; zero writes when not gathering)
    const gs = this.state.gatherState;
    if (gs && gs.completeAt > now - 150) {
      if (!this._gatherEls) {
        this._gatherEls = {
          card: document.getElementById('gather-castbar'),
          label: document.getElementById('gather-castbar-label'),
          fill: document.getElementById('gather-castbar-fill'),
        };
      }
      const { card, label, fill } = this._gatherEls;
      if (!this._gatherBarVisible) {
        card.hidden = false;
        this._gatherBarVisible = true;
      }
      const nodeDef = this.registry.nodes.get(gs.nodeId);
      const labelText = `${gs.animation === 'fish' ? 'Fishing' : 'Harvesting'} ${nodeDef?.name || ''}...`;
      if (labelText !== this._lastGatherLabel) {
        label.textContent = labelText;
        this._lastGatherLabel = labelText;
      }
      const elapsed = Math.max(0, now - gs.startedAt);
      const pct = `${Math.min(100, (elapsed / Math.max(1, gs.durationMs)) * 100).toFixed(1)}%`;
      if (pct !== this._lastGatherPct) {
        fill.style.width = pct;
        this._lastGatherPct = pct;
      }
    } else if (this._gatherBarVisible) {
      if (this._gatherEls?.card) this._gatherEls.card.hidden = true;
      this._gatherBarVisible = false;
    }

    // Live Siege countdown banner refresh (throttled to ~1Hz)
    if (this.siegeState?.active && now - (this._lastSiegeTick || 0) >= 950) {
      this._lastSiegeTick = now;
      this._renderSiegeBanner();
    }
  }

  updateTargetFrame(ent) {
    const card = document.getElementById('target-frame');
    if (!ent || ent.kind === 'projectile') {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    document.getElementById('target-name').textContent =
      ent.guildTag ? `[${ent.guildTag}] ${ent.name}` : ent.name;

    const pActions = document.getElementById('target-player-actions');
    if (ent.kind === 'player') {
      document.getElementById('target-meta').textContent = `${ent.ip || 700} IP`;
      const pct = Math.round((ent.hp / Math.max(1, ent.maxHp)) * 100);
      document.getElementById('target-hp-fill').style.width = `${pct}%`;
      document.getElementById('target-hp-text').textContent = `${ent.hp} / ${ent.maxHp}`;
      pActions.hidden = false;
    } else if (ent.kind === 'mob') {
      document.getElementById('target-meta').textContent = ent.isBoss
        ? `Raid Boss (${ent.difficulty || 'normal'})`
        : `Lv.${ent.level || 1}`;
      const pct = Math.round((ent.hp / Math.max(1, ent.maxHp)) * 100);
      document.getElementById('target-hp-fill').style.width = `${pct}%`;
      document.getElementById('target-hp-text').textContent = `${ent.hp} / ${ent.maxHp}`;
      pActions.hidden = true;
    } else if (ent.kind === 'node') {
      document.getElementById('target-meta').textContent = `${ent.skill} Lv.${ent.levelReq}`;
      const pct = Math.round(((ent.charges || 0) / Math.max(1, ent.maxCharges)) * 100);
      document.getElementById('target-hp-fill').style.width = `${pct}%`;
      document.getElementById('target-hp-text').textContent = `${ent.charges} / ${ent.maxCharges} charges`;
      pActions.hidden = true;
    } else if (ent.kind === 'lootbag') {
      document.getElementById('target-meta').textContent = 'Loot Bag';
      document.getElementById('target-hp-fill').style.width = '100%';
      document.getElementById('target-hp-text').textContent = `${ent.silver || 0} Ag • ${ent.itemCount || 0} items`;
      pActions.hidden = true;
    } else if (ent.kind === 'npc') {
      document.getElementById('target-meta').textContent = ent.role;
      document.getElementById('target-hp-fill').style.width = '100%';
      document.getElementById('target-hp-text').textContent = ent.title || 'Friendly NPC';
      pActions.hidden = true;
    }
  }

  toggleDrawer(tab) {
    const drawer = document.getElementById('side-drawer');
    if (!drawer.hidden && this.activeTab === tab) {
      this.closeDrawer();
      return;
    }
    this.openDrawer(tab);
  }

  openNpcStation(npcId) {
    this.activeNpcId = npcId;
    const stationTab = document.getElementById('tab-btn-station');
    const npc = this.registry.npcs.get(npcId);
    if (stationTab && npc) {
      stationTab.hidden = false;
      stationTab.textContent = npc.name.split(' ').slice(-1)[0];
    }
    this.openDrawer('station');
  }

  openDrawer(tab = 'gear') {
    this.activeTab = tab;
    const drawer = document.getElementById('side-drawer');
    drawer.hidden = false;

    document.getElementById('btn-open-gear')?.setAttribute('aria-pressed', tab === 'gear' ? 'true' : 'false');
    document.getElementById('btn-open-skills')?.setAttribute('aria-pressed', tab === 'skills' ? 'true' : 'false');

    document.querySelectorAll('#drawer-tabs .tab-btn').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.tab === tab);
    });

    if (tab === 'market') {
      this.network.send(ClientMsg.MARKET_ACTION, { mode: 'list' });
    } else if (tab === 'guild') {
      this.network.send(ClientMsg.GUILD_ACTION, { mode: 'sync' });
    }

    this.renderDrawerContent();
  }

  closeDrawer() {
    document.getElementById('side-drawer').hidden = true;
    document.getElementById('btn-open-gear')?.setAttribute('aria-pressed', 'false');
    document.getElementById('btn-open-skills')?.setAttribute('aria-pressed', 'false');
  }

  _renderAuthToolbar() {
    const pill = document.getElementById('hud-auth-pill');
    const signInBtn = document.getElementById('btn-google-signin');
    const signOutBtn = document.getElementById('btn-signout');
    const saveBtn = document.getElementById('btn-save-character');
    const fallbackWrap = document.getElementById('auth-popup-fallback');

    if (this.authUser) {
      if (pill) {
        pill.textContent = `Account: ${this.authUser.displayName || 'Adventurer'}`;
        pill.hidden = false;
      }
      if (signInBtn) signInBtn.hidden = true;
      if (signOutBtn) signOutBtn.hidden = false;
      if (saveBtn) saveBtn.textContent = 'Save Progress';
      if (fallbackWrap) fallbackWrap.hidden = true;
    } else {
      if (pill) pill.hidden = true;
      if (signInBtn) signInBtn.hidden = false;
      if (signOutBtn) signOutBtn.hidden = true;
      if (saveBtn) saveBtn.textContent = 'Save Progress';
    }
  }

  renderDrawerContent() {
    const body = document.getElementById('drawer-body');
    const titleEl = document.getElementById('drawer-title');
    const subEl = document.getElementById('drawer-subtitle');
    if (!body) return;

    if (this.activeTab === 'journal') {
      titleEl.textContent = 'Adventurer Journal & Tavern Board';
      subEl.textContent = 'Record private expedition notes or post public notices for fellow travelers';
      this._renderJournalTab(body);
      return;
    }

    if (!this.state) return;

    if (this.activeTab === 'gear') {
      titleEl.textContent = 'Classless Loadout & Pack';
      subEl.textContent = 'Click equipped gear to unequip • Click bag items to equip or consume';
      this._renderGearAndBagTab(body);
    } else if (this.activeTab === 'skills') {
      titleEl.textContent = 'Mastery & Life Skills';
      subEl.textContent = 'Gather, craft, haul, and battle to level up from 1 to 99';
      this._renderSkillsTab(body);
    } else if (this.activeTab === 'craft') {
      const rrr = Math.round(
        computeCraftingReturnRate(this.state.zoneRules?.craftingBonus || 0) * 100
      );
      titleEl.textContent = 'Artisan Recipes';
      subEl.textContent = `Stand near a Forge, Workbench, or Campfire • Current Zone RRR: ${rrr}%`;
      this._renderCraftingTab(body, null);
    } else if (this.activeTab === 'market') {
      const zName = this.registry.zones.get(this.state.zoneId)?.name || this.state.zoneId;
      titleEl.textContent = `${zName} Auction House`;
      subEl.textContent = 'Regional Buy & Sell Order Book • Stand near a Market Broker to trade';
      this._renderMarketTab(body);
    } else if (this.activeTab === 'guild') {
      titleEl.textContent = 'Guild, Shared Vault & Territories';
      subEl.textContent = 'Found a guild, pool shared loot & silver, and conquer realm territories';
      this._renderGuildTab(body);
    } else if (this.activeTab === 'station') {
      this._renderNpcStationTab(body, titleEl, subEl);
    } else if (this.activeTab === 'travel') {
      titleEl.textContent = 'Realm Travel & Raid Party';
      subEl.textContent = 'Switch zones, flag for PvP, or form a co-op Raid Party';
      this._renderTravelAndPartyTab(body);
    }
  }

  _renderJournalTab(body) {
    const user = this.authUser;
    const charDoc = this.journalData?.characterDoc;
    const myNotes = this.journalData?.myNotes || [];
    const publicNotes = this.journalData?.publicNotes || [];
    const savedAt = charDoc?.updatedAt || this.state?.lastSavedAt;
    const savedText = savedAt
      ? `Last saved ${new Date(savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
      : 'Not saved yet';

    let html = `
      <div class="section-block">
        <div class="section-title">Character Save</div>
        <div class="journal-card">
          <div class="journal-card-head">
            <span class="journal-card-title">${this._esc(this.state?.name || user?.displayName || 'Wayfarer')}</span>
            <span class="journal-card-meta">${user ? this._esc(savedText) : 'Sign in with Google to save'}</span>
          </div>
          <div class="journal-form-row">
            <span>${user ? 'Your gear, silver, skills, and city banks stay linked to your account.' : 'Exploring as a visitor — sign in with Google when you are ready to save.'}</span>
            <button type="button" id="btn-journal-save-char" class="btn-primary-sm">${user ? 'Save Now' : 'Sign in & Save'}</button>
          </div>
        </div>
      </div>

      <div class="section-block">
        <div class="section-title">New Journal Entry or Tavern Notice</div>
        <form id="journal-create-form" class="journal-form" autocomplete="off">
          <input id="journal-title-input" type="text" maxlength="80" placeholder="Entry title (e.g., Looking for Obsidian Citadel raid party)" required />
          <textarea id="journal-body-input" maxlength="400" placeholder="Write your expedition notes, trade offers, or caravan route reminders..." required></textarea>
          <div class="journal-form-row">
            <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
              <input id="journal-public-toggle" type="checkbox" />
              <span>Pin publicly to Oakhaven Tavern Board</span>
            </label>
            <button type="submit" class="btn-primary-sm">Save Entry</button>
          </div>
        </form>
      </div>
    `;

    if (user) {
      html += `<div class="section-block"><div class="section-title">My Expedition Notes (${myNotes.length})</div>`;
      if (myNotes.length === 0) {
        html += `<p class="empty-hint">No personal entries yet. Save a note above to keep track of recipes, routes, or goals.</p>`;
      } else {
        for (const n of myNotes) {
          html += `
            <div class="journal-card">
              <div class="journal-card-head">
                <span class="journal-card-title">${this._esc(n.title)}</span>
                <span class="journal-card-meta">${n.isPublic ? 'Public Notice' : 'Private'} • ${this._esc(n.zoneId || 'oakhaven_city')}</span>
              </div>
              <div class="journal-card-body">${this._esc(n.body)}</div>
              <div style="margin-top:6px;text-align:right;">
                <button type="button" class="btn-chip" data-delete-note="${this._esc(n.id)}">Delete</button>
              </div>
            </div>
          `;
        }
      }
      html += `</div>`;

      html += `<div class="section-block"><div class="section-title">Oakhaven Tavern Board (${publicNotes.length})</div>`;
      if (publicNotes.length === 0) {
        html += `<p class="empty-hint">No public notices pinned yet. Check "Pin publicly" above to post one for other players.</p>`;
      } else {
        for (const n of publicNotes) {
          html += `
            <div class="journal-card">
              <div class="journal-card-head">
                <span class="journal-card-title">${this._esc(n.title)}</span>
                <span class="journal-card-meta">by ${this._esc(n.authorName || 'Adventurer')}</span>
              </div>
              <div class="journal-card-body">${this._esc(n.body)}</div>
            </div>
          `;
        }
      }
      html += `</div>`;
    } else {
      html += `
        <div class="section-block">
          <div class="section-title">Oakhaven Tavern Board</div>
          <p class="empty-hint">Sign in with Google to view your saved notes and read or post public Tavern Board notices.</p>
        </div>
      `;
    }

    body.innerHTML = html;

    body.querySelector('#btn-journal-save-char')?.addEventListener('click', () => {
      document.getElementById('btn-save-character')?.click();
    });

    body.querySelector('#journal-create-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!this.firebase) return;
      const titleInput = body.querySelector('#journal-title-input');
      const bodyInput = body.querySelector('#journal-body-input');
      const publicToggle = body.querySelector('#journal-public-toggle');
      try {
        await this.firebase.createAdventurerNote({
          title: titleInput?.value || '',
          body: bodyInput?.value || '',
          zoneId: this.state?.zoneId || 'oakhaven_city',
          isPublic: Boolean(publicToggle?.checked),
          authorName: this.state?.name || this.authUser?.displayName || 'Adventurer',
        });
        if (titleInput) titleInput.value = '';
        if (bodyInput) bodyInput.value = '';
        if (publicToggle) publicToggle.checked = false;
        this.showToast('Journal entry saved!', 'success');
      } catch (err) {
        this.showToast(err?.message || 'Could not save entry.', 'warn');
      }
    });

    body.querySelectorAll('[data-delete-note]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await this.firebase?.deleteAdventurerNote(btn.dataset.deleteNote);
          this.showToast('Entry deleted.', 'info');
        } catch (err) {
          this.showToast(err?.message || 'Could not delete entry.', 'warn');
        }
      });
    });
  }

  _qualityInfo(itemId) {
    const q = getItemQuality(itemId);
    if (!q || q === 'normal') return null;
    const cfg = this.registry.gameplay?.crafting?.qualities?.[q];
    const label = cfg?.label || q.charAt(0).toUpperCase() + q.slice(1);
    const shortMap = { good: 'GD', outstanding: 'OS', excellent: 'EX', masterpiece: 'MP' };
    return {
      key: q,
      label,
      short: shortMap[q] || q.slice(0, 2).toUpperCase(),
      ipBonus: cfg?.ipBonus || 0,
    };
  }

  _qualityBadgeHtml(itemId) {
    const qi = this._qualityInfo(itemId);
    if (!qi) return '';
    return `<span class="quality-badge ${qi.key}" title="+${qi.ipBonus} IP">${this._esc(qi.label)}</span>`;
  }

  _itemLabelHtml(itemId, { includeIcon = true } = {}) {
    const noted = isNoteItemId(itemId);
    const def = this.registry.items.get(getBaseItemId(itemId));
    const name = def?.name || itemId;
    const icon = includeIcon ? `${def?.icon || '📦'} ` : '';
    return `${icon}${this._esc(name)}${this._qualityBadgeHtml(itemId)}${noted ? ' (Note)' : ''}`;
  }

  _renderGearAndBagTab(body) {
    const s = this.state;
    const l = s.loadout || {};
    const eq = s.equipment || {};

    const cosmeticId = s.cosmetics?.outfitSkin;
    const cosmeticDef = cosmeticId ? this.registry.items.get(getBaseItemId(cosmeticId)) : null;
    const suppressed = l.appearance?.cosmeticsSuppressed;

    let html = `
      <div class="stats-summary-grid">
        <div class="stat-tile">
          <div class="stat-tile-label">Item Power</div>
          <div class="stat-tile-val">${l.effectiveIp || 700} <small>(Raw ${l.rawIp || 700})</small></div>
        </div>
        <div class="stat-tile">
          <div class="stat-tile-label">Attack / Armor</div>
          <div class="stat-tile-val">${l.attackPower || 14} / ${l.armor || 8}</div>
        </div>
        <div class="stat-tile">
          <div class="stat-tile-label">Carry Capacity</div>
          <div class="stat-tile-val">${l.passiveCarryCapacity || 50}${l.activeCarryCapacity ? ` (+${l.activeCarryCapacity} Ox)` : ''} kg</div>
        </div>
      </div>

      <div class="section-label">Equipped Gear ("You Are What You Wear")</div>
      <div class="equip-grid">
    `;

    for (const slot of EQUIP_SLOTS) {
      const isOffLocked = slot === 'offHand' && l.offHandLocked;
      const itemId = isOffLocked ? null : eq[slot];
      const def = itemId ? this.registry.items.get(getBaseItemId(itemId)) : null;
      const qBadge = itemId ? this._qualityBadgeHtml(itemId) : '';
      html += `
        <button type="button" class="equip-card ${isOffLocked ? 'is-locked' : ''}" data-unequip="${slot}" ${!def ? 'disabled' : ''}>
          <span class="equip-icon">${isOffLocked ? '🔒' : def?.icon || '▫️'}</span>
          <div class="equip-info">
            <div class="equip-slot-tag">${SLOT_LABELS[slot]}</div>
            <div class="equip-item-name">${isOffLocked ? 'Locked by 2H Weapon' : `${this._esc(def?.name || 'Empty')}${qBadge}`}</div>
          </div>
        </button>
      `;
    }

    // Cosmetic Wardrobe Slot
    html += `
        <button type="button" class="equip-card" data-unequip="outfitSkin" ${!cosmeticDef ? 'disabled' : ''}>
          <span class="equip-icon">${cosmeticDef?.icon || '🎭'}</span>
          <div class="equip-info">
            <div class="equip-slot-tag">Cosmetic Wardrobe ${suppressed ? '• HIDDEN IN PVP' : ''}</div>
            <div class="equip-item-name">${this._esc(cosmeticDef?.name || 'None (Real Armor)')}</div>
          </div>
        </button>
      </div>

      <div class="section-label">Inventory (${s.inventory.slots.length} / ${this.registry.gameplay?.inventory?.maxSlots ?? 32} slots • ${s.inventory.currentWeight.toFixed(1)} kg)</div>
      <div class="inv-grid">
    `;

    const noteUnitWeight = this.registry.gameplay?.inventory?.noteUnitWeight ?? 0.01;
    s.inventory.slots.forEach((entry, idx) => {
      const noted = isNoteItemId(entry.itemId);
      const baseId = getBaseItemId(entry.itemId);
      const def = this.registry.items.get(baseId);
      if (!def) return;
      const qi = this._qualityInfo(entry.itemId);
      const w = noted ? noteUnitWeight * entry.qty : (def.weight || 0) * entry.qty;
      html += `
        <button
          type="button"
          class="inv-cell"
          data-inv-idx="${idx}"
          title="${this._esc(def.name)}${qi ? ` [${qi.label} +${qi.ipBonus} IP]` : ''}${noted ? ' (Bank Note)' : ''} — ${this._esc(def.description || '')} [${w.toFixed(2)} kg]"
        >
          ${noted ? '<span class="inv-note-tag">NOTE</span>' : qi ? `<span class="inv-quality-tag ${qi.key}">${this._esc(qi.short)}</span>` : ''}
          ${entry.qty > 1 ? `<span class="inv-qty">x${entry.qty}</span>` : ''}
          <span class="slot-icon">${def.icon || '📦'}</span>
          <span class="inv-name">${this._esc(def.name)}</span>
        </button>
      `;
    });

    html += `</div>`;
    body.innerHTML = html;

    body.querySelectorAll('[data-unequip]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.UNEQUIP, { slot: btn.dataset.unequip });
      });
    });

    body.querySelectorAll('[data-inv-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const invIndex = Number(btn.dataset.invIdx);
        this.network.send(ClientMsg.EQUIP, { invIndex });
      });
    });
  }

  _renderSkillsTab(body) {
    const xpMap = this.state.skillsXp || {};
    const skillsList = [
      ['combat', '⚔️ Combat Mastery'],
      ['woodcutting', '🪓 Woodcutting'],
      ['mining', '⛏️ Prospecting & Mining'],
      ['fishing', '🎣 Angling & Fishing'],
      ['crafting', '🔨 Forging & Artisanry'],
      ['cooking', '🍲 Hearth Cooking'],
      ['hauling', '🐂 Caravan Hauling'],
    ];

    body.innerHTML = `
      <div class="list-stack">
        ${skillsList
          .map(([key, label]) => {
            const prog = xpProgress(xpMap[key] || 0);
            const pct = Math.round(prog.ratio * 100);
            return `
              <div class="row-card">
                <div class="row-card-top">
                  <span class="row-card-title">${label}</span>
                  <span class="badge badge-gold">Lv. ${prog.level}</span>
                </div>
                <div class="row-card-sub">${xpMap[key] || 0} Total XP (${prog.current} / ${prog.needed || 0} to next)</div>
                <div class="meter meter-hp" style="margin-top:6px;height:9px">
                  <div class="meter-fill" style="width:${pct}%"></div>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  }

  _renderCraftingTab(body, filterStationType = null) {
    const invSlots = this.state.inventory?.slots || [];
    const countHave = (itemId) =>
      invSlots.filter((s) => s.itemId === itemId).reduce((acc, s) => acc + s.qty, 0);
    const rrrPct = Math.round(
      computeCraftingReturnRate(this.state.zoneRules?.craftingBonus || 0) * 100
    );

    const recipes = this.registry.recipes
      .all()
      .filter((r) => !filterStationType || r.stationType === filterStationType);

    body.innerHTML = `
      <div class="list-stack">
        ${recipes
          .map((r) => {
            const outDef = this.registry.items.get(r.output.itemId);
            const ingText = r.ingredients
              .map((ing) => {
                const d = this.registry.items.get(ing.itemId);
                const have = countHave(ing.itemId);
                return `${have}/${ing.qty} ${d?.name || ing.itemId}`;
              })
              .join(' • ');
            return `
              <div class="row-card">
                <div class="row-card-top">
                  <span class="row-card-title">${outDef?.icon || '⚒️'} ${this._esc(r.name)}</span>
                  <span class="badge badge-coin">${(r.stationType || 'field').toUpperCase()} • Lv.${r.levelReq}</span>
                </div>
                <div class="row-card-sub">Requires: ${this._esc(ingText)} ${rrrPct > 0 ? `• <strong>${rrrPct}% RRR</strong>` : ''}</div>
                <div class="row-card-actions">
                  <button type="button" class="btn-primary-sm" data-craft="${r.id}" data-qty="1">Craft x1</button>
                  <button type="button" class="btn-hud" data-craft="${r.id}" data-qty="5">Craft x5</button>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    `;

    body.querySelectorAll('[data-craft]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.CRAFT, {
          recipeId: btn.dataset.craft,
          count: Number(btn.dataset.qty) || 1,
        });
      });
    });
  }

  _renderMarketTab(body) {
    const s = this.state;
    const m = this.marketState;
    const zoneId = m?.zoneId || s.zoneId;
    const zName = this.registry.zones.get(zoneId)?.name || zoneId;
    const taxPct = Math.round((m?.taxRate ?? this.registry.gameplay?.market?.taxRate ?? 0.04) * 100);
    const terrOwner =
      this.guildState?.territories?.[zoneId]?.ownerGuildName ||
      s.zoneRules?.factionOwner ||
      'Realm Crown';

    const claimable = m?.claimable || { silver: 0, items: [] };
    const hasClaim = (claimable.silver || 0) > 0 || (claimable.items || []).length > 0;

    const sellOrders = m?.sellOrders || [];
    const buyOrders = m?.buyOrders || [];
    const myOrders = m?.myOrders || [];
    const disallowed = new Set(this.registry.gameplay?.trade?.disallowedCategories || ['cargo']);

    const bagSellable = (s.inventory?.slots || []).filter((slot) => {
      if (isNoteItemId(slot.itemId)) return false;
      const def = this.registry.items.get(getBaseItemId(slot.itemId));
      return def && def.tradeable !== false && !disallowed.has(def.category);
    });

    const catalogBuyable = this.registry.items
      .all()
      .filter((it) => it.tradeable !== false && !disallowed.has(it.category));

    const side = this._marketOrderSide === 'buy' ? 'buy' : 'sell';
    const itemOptions =
      side === 'sell'
        ? bagSellable.map((slot) => {
            const def = this.registry.items.get(getBaseItemId(slot.itemId));
            const qi = this._qualityInfo(slot.itemId);
            return `<option value="${this._esc(slot.itemId)}">${this._esc(def?.name || slot.itemId)}${qi ? ` [${qi.label}]` : ''} (Have x${slot.qty})</option>`;
          })
        : catalogBuyable.map(
            (it) =>
              `<option value="${this._esc(it.id)}">${this._esc(it.name)} (Ref ~${it.value || 10} Ag)</option>`
          );

    const claimItemsSummary = (claimable.items || [])
      .map((it) => {
        const def = this.registry.items.get(getBaseItemId(it.itemId));
        return `${it.qty}x ${def?.name || it.itemId}`;
      })
      .join(', ');

    body.innerHTML = `
      <div class="row-card" style="margin-bottom:10px">
        <div class="row-card-top">
          <span class="row-card-title">⚖️ ${this._esc(zName)} Order Book</span>
          <span class="badge badge-coin">${taxPct}% Tax • ${s.inventory?.silver ?? 0} Ag</span>
        </div>
        <div class="row-card-sub">
          Orders are local to ${this._esc(zName)}. 25% of trade tax supports <strong>${this._esc(terrOwner)}</strong>.
        </div>
        <div class="row-card-actions">
          <button type="button" class="btn-hud" id="btn-market-refresh">Refresh Book</button>
          ${
            hasClaim
              ? `<button type="button" class="btn-primary-sm" id="btn-market-claim">Claim Escrow (${claimable.silver || 0} Ag${claimItemsSummary ? `, ${this._esc(claimItemsSummary)}` : ''})</button>`
              : ''
          }
        </div>
      </div>

      <div class="section-label">Place Limit Order</div>
      <form id="market-order-form" class="realm-form" autocomplete="off">
        <div class="form-grid-2">
          <div class="form-field">
            <label for="mkt-side">Order Type</label>
            <select id="mkt-side" name="side">
              <option value="sell" ${side === 'sell' ? 'selected' : ''}>Sell from Bag</option>
              <option value="buy" ${side === 'buy' ? 'selected' : ''}>Buy Bid (Escrow Ag)</option>
            </select>
          </div>
          <div class="form-field">
            <label for="mkt-item">Item</label>
            <select id="mkt-item" name="itemId" required>
              ${itemOptions.length ? itemOptions.join('') : '<option value="">No listable items</option>'}
            </select>
          </div>
        </div>
        <div class="form-grid-2">
          <div class="form-field">
            <label for="mkt-qty">Quantity</label>
            <input id="mkt-qty" name="qty" type="number" min="1" max="999" value="1" required />
          </div>
          <div class="form-field">
            <label for="mkt-price">Unit Price (Ag)</label>
            <input id="mkt-price" name="unitPrice" type="number" min="1" max="1000000" value="25" required />
          </div>
        </div>
        <div class="row-card-actions" style="margin-top:2px;justify-content:flex-end">
          <button type="submit" class="btn-primary-sm" ${itemOptions.length === 0 ? 'disabled' : ''}>
            ${side === 'sell' ? 'List Sell Order' : 'Post Buy Bid'}
          </button>
        </div>
      </form>

      <div class="section-label">Sell Offers in ${this._esc(zName)} (${sellOrders.length})</div>
      <div class="table-wrapper" tabindex="0" role="region" aria-label="Regional Sell Offers">
        <table class="realm-table">
          <thead>
            <tr>
              <th scope="col">Item</th>
              <th scope="col" class="num-cell">Qty</th>
              <th scope="col" class="num-cell">Price</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            ${
              sellOrders.length === 0
                ? `<tr><td colspan="4" class="empty-hint">No active sell listings in this zone.</td></tr>`
                : sellOrders
                    .slice(0, 20)
                    .map(
                      (ord) => `
                        <tr>
                          <td data-label="Item">${this._itemLabelHtml(ord.itemId)}<div class="row-card-sub">by ${this._esc(ord.ownerName || 'Trader')}</div></td>
                          <td data-label="Qty" class="num-cell">${ord.remainingQty}</td>
                          <td data-label="Price" class="num-cell">${ord.unitPrice} Ag</td>
                          <td data-label="Action">
                            <button type="button" class="btn-primary-sm" data-mkt-quickbuy="${this._esc(ord.itemId)}" data-price="${ord.unitPrice}">Buy 1</button>
                          </td>
                        </tr>
                      `
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>

      <div class="section-label">Buy Bids in ${this._esc(zName)} (${buyOrders.length})</div>
      <div class="table-wrapper" tabindex="0" role="region" aria-label="Regional Buy Bids">
        <table class="realm-table">
          <thead>
            <tr>
              <th scope="col">Item</th>
              <th scope="col" class="num-cell">Want</th>
              <th scope="col" class="num-cell">Bid</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            ${
              buyOrders.length === 0
                ? `<tr><td colspan="4" class="empty-hint">No active buy bids in this zone.</td></tr>`
                : buyOrders
                    .slice(0, 20)
                    .map(
                      (ord) => `
                        <tr>
                          <td data-label="Item">${this._itemLabelHtml(ord.itemId)}<div class="row-card-sub">by ${this._esc(ord.ownerName || 'Buyer')}</div></td>
                          <td data-label="Want" class="num-cell">${ord.remainingQty}</td>
                          <td data-label="Bid" class="num-cell">${ord.unitPrice} Ag</td>
                          <td data-label="Action">
                            <button type="button" class="btn-hud" data-mkt-quicksell="${this._esc(ord.itemId)}" data-price="${ord.unitPrice}">Fill 1</button>
                          </td>
                        </tr>
                      `
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>

      <div class="section-label">My Active Orders (${myOrders.length})</div>
      <div class="table-wrapper" tabindex="0" role="region" aria-label="My Active Market Orders">
        <table class="realm-table">
          <thead>
            <tr>
              <th scope="col">Side</th>
              <th scope="col">Item</th>
              <th scope="col" class="num-cell">Rem / Price</th>
              <th scope="col">Cancel</th>
            </tr>
          </thead>
          <tbody>
            ${
              myOrders.length === 0
                ? `<tr><td colspan="4" class="empty-hint">You have no resting market orders.</td></tr>`
                : myOrders
                    .map(
                      (ord) => `
                        <tr>
                          <td data-label="Side"><span class="badge ${ord.side === 'sell' ? 'badge-gold' : 'badge-safe'}">${ord.side.toUpperCase()}</span></td>
                          <td data-label="Item">${this._itemLabelHtml(ord.itemId)}<div class="row-card-sub">${this._esc(this.registry.zones.get(ord.zoneId)?.name || ord.zoneId)}</div></td>
                          <td data-label="Rem / Price" class="num-cell">${ord.remainingQty} @ ${ord.unitPrice} Ag</td>
                          <td data-label="Cancel">
                            <button type="button" class="btn-hud btn-hud-warn" data-mkt-cancel="${this._esc(ord.id)}">Cancel</button>
                          </td>
                        </tr>
                      `
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>
    `;

    body.querySelector('#btn-market-refresh')?.addEventListener('click', () => {
      this.network.send(ClientMsg.MARKET_ACTION, { mode: 'list' });
    });

    body.querySelector('#btn-market-claim')?.addEventListener('click', () => {
      this.network.send(ClientMsg.MARKET_ACTION, { mode: 'claim' });
    });

    body.querySelector('#mkt-side')?.addEventListener('change', (e) => {
      this._marketOrderSide = e.target.value === 'buy' ? 'buy' : 'sell';
      this._renderMarketTab(body);
    });

    body.querySelector('#market-order-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const itemId = body.querySelector('#mkt-item')?.value;
      const qty = Math.floor(Number(body.querySelector('#mkt-qty')?.value) || 0);
      const unitPrice = Math.floor(Number(body.querySelector('#mkt-price')?.value) || 0);
      if (!itemId || qty <= 0 || unitPrice <= 0) return;
      this.network.send(ClientMsg.MARKET_ACTION, {
        mode: this._marketOrderSide === 'buy' ? 'buy_order' : 'sell_order',
        itemId,
        qty,
        unitPrice,
      });
    });

    body.querySelectorAll('[data-mkt-quickbuy]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.MARKET_ACTION, {
          mode: 'buy_order',
          itemId: btn.dataset.mktQuickbuy,
          qty: 1,
          unitPrice: Number(btn.dataset.price) || 1,
        });
      });
    });

    body.querySelectorAll('[data-mkt-quicksell]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.MARKET_ACTION, {
          mode: 'sell_order',
          itemId: btn.dataset.mktQuicksell,
          qty: 1,
          unitPrice: Number(btn.dataset.price) || 1,
        });
      });
    });

    body.querySelectorAll('[data-mkt-cancel]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.MARKET_ACTION, {
          mode: 'cancel',
          orderId: btn.dataset.mktCancel,
        });
      });
    });
  }

  _renderGuildTab(body) {
    const s = this.state;
    const gs = this.guildState;
    const guild = gs?.guild || null;
    const myKey = gs?.myAccountKey || '';
    const invites = gs?.pendingInvites || [];
    const territories = Object.values(gs?.territories || this.siegeState?.territories || {});
    const guildCfg = this.registry.gameplay?.guild || { createCostSilver: 150, maxMembers: 30 };

    const myMember = guild?.members?.find((m) => m.accountKey === myKey) || null;
    const isLeader = myMember?.role === 'leader';
    const isOfficerOrLeader = isLeader || myMember?.role === 'officer';

    let html = '';

    if (invites.length > 0) {
      html += `<div class="section-label">Pending Guild Invites</div><div class="list-stack" style="margin-bottom:10px">`;
      for (const inv of invites) {
        html += `
          <div class="row-card">
            <div class="row-card-top">
              <span class="row-card-title">[${this._esc(inv.guildTag)}] ${this._esc(inv.guildName)}</span>
              <span class="badge badge-gold">From ${this._esc(inv.fromName)}</span>
            </div>
            <div class="row-card-actions">
              <button type="button" class="btn-primary-sm" data-guild-join="${this._esc(inv.guildId)}">Accept &amp; Join Guild</button>
            </div>
          </div>
        `;
      }
      html += `</div>`;
    }

    if (!guild) {
      html += `
        <div class="section-label">Found a New Guild (${guildCfg.createCostSilver || 150} Ag)</div>
        <form id="guild-create-form" class="realm-form" autocomplete="off">
          <div class="form-grid-2">
            <div class="form-field">
              <label for="guild-name-input">Guild Name (3–24)</label>
              <input id="guild-name-input" type="text" minlength="3" maxlength="24" placeholder="Iron Vanguard" required />
            </div>
            <div class="form-field">
              <label for="guild-tag-input">Tag (2–4)</label>
              <input id="guild-tag-input" type="text" minlength="2" maxlength="4" placeholder="IRON" required />
            </div>
          </div>
          <div class="row-card-actions" style="margin-top:2px;justify-content:flex-end">
            <button type="submit" class="btn-primary-sm">Found Guild (${guildCfg.createCostSilver || 150} Ag)</button>
          </div>
        </form>
      `;
    } else {
      const vault = guild.vaultSlots || [];
      const disallowed = new Set(this.registry.gameplay?.trade?.disallowedCategories || ['cargo']);
      const depositable = (s.inventory?.slots || []).filter((slot) => {
        if (isNoteItemId(slot.itemId)) return false;
        const def = this.registry.items.get(getBaseItemId(slot.itemId));
        return def && def.tradeable !== false && !disallowed.has(def.category);
      });

      html += `
        <div class="row-card" style="margin-bottom:10px">
          <div class="row-card-top">
            <span class="row-card-title">🛡️ [${this._esc(guild.tag)}] ${this._esc(guild.name)}</span>
            <span class="badge badge-gold">${guild.members.length}/${guildCfg.maxMembers || 30} Members</span>
          </div>
          <div class="row-card-sub">
            Shared Treasury: <strong>${guild.treasurySilver || 0} Ag</strong> • Your Rank: <strong>${this._esc((myMember?.role || 'member').toUpperCase())}</strong>
          </div>
          <div class="row-card-actions">
            <button type="button" class="btn-hud btn-hud-warn" id="btn-guild-leave">Leave Guild</button>
          </div>
        </div>

        <div class="section-label">Guild Treasury (${guild.treasurySilver || 0} Ag)</div>
        <form id="guild-treasury-form" class="realm-form" autocomplete="off">
          <div class="form-field">
            <label for="guild-treasury-amt">Silver Amount</label>
            <input id="guild-treasury-amt" type="number" min="1" max="1000000" value="50" required />
          </div>
          <div class="row-card-actions" style="margin-top:2px">
            <button type="submit" class="btn-primary-sm" data-treasury-mode="treasury_deposit">Deposit Silver</button>
            ${
              isOfficerOrLeader
                ? `<button type="button" class="btn-hud" id="btn-guild-treasury-withdraw">Withdraw Silver</button>`
                : ''
            }
          </div>
        </form>

        <div class="section-label">Roster (${guild.members.length})</div>
        <div class="table-wrapper" tabindex="0" role="region" aria-label="Guild Member Roster">
          <table class="realm-table">
            <thead>
              <tr>
                <th scope="col">Adventurer</th>
                <th scope="col">Role</th>
                <th scope="col">Manage</th>
              </tr>
            </thead>
            <tbody>
              ${guild.members
                .map((m) => {
                  const canManage = isLeader && m.accountKey !== myKey;
                  const canKick =
                    isOfficerOrLeader &&
                    m.accountKey !== myKey &&
                    m.role !== 'leader' &&
                    !(myMember?.role === 'officer' && m.role === 'officer');
                  return `
                    <tr>
                      <td data-label="Adventurer">${this._esc(m.name)}</td>
                      <td data-label="Role"><span class="badge ${m.role === 'leader' ? 'badge-gold' : m.role === 'officer' ? 'badge-safe' : 'badge-coin'}">${this._esc(m.role.toUpperCase())}</span></td>
                      <td data-label="Manage">
                        ${
                          canManage && m.role === 'member'
                            ? `<button type="button" class="btn-chip" data-guild-rank="promote" data-key="${this._esc(m.accountKey)}">Promote</button>`
                            : canManage && m.role === 'officer'
                            ? `<button type="button" class="btn-chip" data-guild-rank="demote" data-key="${this._esc(m.accountKey)}">Demote</button>`
                            : ''
                        }
                        ${
                          canKick
                            ? `<button type="button" class="btn-chip btn-hud-warn" data-guild-kick="${this._esc(m.accountKey)}">Kick</button>`
                            : ''
                        }
                      </td>
                    </tr>
                  `;
                })
                .join('')}
            </tbody>
          </table>
        </div>

        <div class="section-label">Shared Guild Vault (${vault.length} stacks)</div>
        <div class="list-stack" style="margin-bottom:10px">
          ${
            vault.length === 0
              ? `<div class="empty-hint">Guild Vault is empty. Deposit spare gear or materials below.</div>`
              : vault
                  .map(
                    (entry) => `
                      <div class="row-card">
                        <div class="row-card-top">
                          <span class="row-card-title">${this._itemLabelHtml(entry.itemId)}</span>
                          <span class="badge badge-gold">x${entry.qty}</span>
                        </div>
                        ${
                          isOfficerOrLeader
                            ? `<div class="row-card-actions">
                                <button type="button" class="btn-hud" data-gvault-w="${this._esc(entry.itemId)}" data-qty="1">Withdraw 1</button>
                                <button type="button" class="btn-hud" data-gvault-w="${this._esc(entry.itemId)}" data-qty="${entry.qty}">All</button>
                              </div>`
                            : `<div class="row-card-sub">Leaders &amp; Officers can withdraw items.</div>`
                        }
                      </div>
                    `
                  )
                  .join('')
          }
        </div>

        <div class="section-label">Deposit from Inventory</div>
        <div class="list-stack" style="margin-bottom:10px">
          ${
            depositable.length === 0
              ? `<div class="empty-hint">No depositable items in your inventory.</div>`
              : depositable
                  .map(
                    (entry) => `
                      <div class="row-card">
                        <div class="row-card-top">
                          <span class="row-card-title">${this._itemLabelHtml(entry.itemId)}</span>
                          <span class="badge badge-coin">x${entry.qty}</span>
                        </div>
                        <div class="row-card-actions">
                          <button type="button" class="btn-hud" data-gvault-d="${this._esc(entry.itemId)}" data-qty="1">Deposit 1</button>
                          <button type="button" class="btn-hud" data-gvault-d="${this._esc(entry.itemId)}" data-qty="${entry.qty}">Deposit All</button>
                        </div>
                      </div>
                    `
                  )
                  .join('')
          }
        </div>
      `;
    }

    const nextSiegeText = this.siegeState?.active
      ? `ACTIVE NOW in ${this.registry.zones.get(this.siegeState.zoneId)?.name || this.siegeState.zoneId}!`
      : this.siegeState?.nextScheduledAt
      ? `Next Scheduled Siege (${this.registry.zones.get(this.siegeState.nextZoneId)?.name || this.siegeState.nextZoneId}) in ${Math.max(1, Math.ceil((this.siegeState.nextScheduledAt - Date.now()) / 60000))}m`
      : 'Territory Sieges run on scheduled realm intervals';

    html += `
      <div class="section-label">Realm Territories &amp; Siege Schedule</div>
      <div class="empty-hint">${this._esc(nextSiegeText)}</div>
      <div class="table-wrapper" tabindex="0" role="region" aria-label="Realm Territory Control">
        <table class="realm-table">
          <thead>
            <tr>
              <th scope="col">Zone</th>
              <th scope="col">Controlling Guild / Faction</th>
            </tr>
          </thead>
          <tbody>
            ${territories
              .map(
                (t) => `
                  <tr>
                    <td data-label="Zone">${this._esc(t.zoneName || t.zoneId)}</td>
                    <td data-label="Controller">
                      ${
                        t.ownerGuildTag
                          ? `<span class="badge badge-gold">[${this._esc(t.ownerGuildTag)}] ${this._esc(t.ownerGuildName)}</span>`
                          : this._esc(t.ownerGuildName || 'Unclaimed')
                      }
                    </td>
                  </tr>
                `
              )
              .join('')}
          </tbody>
        </table>
      </div>
    `;

    body.innerHTML = html;

    body.querySelectorAll('[data-guild-join]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.GUILD_ACTION, {
          mode: 'join',
          guildId: btn.dataset.guildJoin,
        });
      });
    });

    body.querySelector('#guild-create-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = body.querySelector('#guild-name-input')?.value?.trim();
      const tag = body.querySelector('#guild-tag-input')?.value?.trim();
      if (!name || !tag) return;
      this.network.send(ClientMsg.GUILD_ACTION, { mode: 'create', name, tag });
    });

    body.querySelector('#btn-guild-leave')?.addEventListener('click', () => {
      this.network.send(ClientMsg.GUILD_ACTION, { mode: 'leave' });
    });

    body.querySelector('#guild-treasury-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const silver = Math.floor(Number(body.querySelector('#guild-treasury-amt')?.value) || 0);
      if (silver > 0) {
        this.network.send(ClientMsg.GUILD_ACTION, { mode: 'treasury_deposit', silver });
      }
    });

    body.querySelector('#btn-guild-treasury-withdraw')?.addEventListener('click', () => {
      const silver = Math.floor(Number(body.querySelector('#guild-treasury-amt')?.value) || 0);
      if (silver > 0) {
        this.network.send(ClientMsg.GUILD_ACTION, { mode: 'treasury_withdraw', silver });
      }
    });

    body.querySelectorAll('[data-guild-rank]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.GUILD_ACTION, {
          mode: btn.dataset.guildRank,
          targetAccountKey: btn.dataset.key,
        });
      });
    });

    body.querySelectorAll('[data-guild-kick]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.GUILD_ACTION, {
          mode: 'kick',
          targetAccountKey: btn.dataset.guildKick,
        });
      });
    });

    body.querySelectorAll('[data-gvault-w]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.GUILD_ACTION, {
          mode: 'vault_withdraw',
          itemId: btn.dataset.gvaultW,
          qty: Number(btn.dataset.qty) || 1,
        });
      });
    });

    body.querySelectorAll('[data-gvault-d]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.GUILD_ACTION, {
          mode: 'vault_deposit',
          itemId: btn.dataset.gvaultD,
          qty: Number(btn.dataset.qty) || 1,
        });
      });
    });
  }

  _renderNpcStationTab(body, titleEl, subEl) {
    const npc = this.activeNpcId ? this.registry.npcs.get(this.activeNpcId) : null;
    if (!npc) {
      body.innerHTML = `<p class="row-card-sub">Click an NPC in town or the outpost to open their station.</p>`;
      return;
    }

    titleEl.textContent = `${npc.name} — ${npc.title || npc.role}`;
    subEl.textContent = npc.dialogue || '';

    if (npc.role === 'crafter') {
      this._renderCraftingTab(body, npc.stationType);
      return;
    }

    if (npc.role === 'banker') {
      this._renderBankStation(body);
      return;
    }

    if (npc.role === 'merchant') {
      this._renderMerchantStation(body, npc);
      return;
    }

    if (npc.role === 'caravan_origin' || npc.role === 'caravan_dest') {
      this._renderCaravanAndOutpostStation(body, npc);
      return;
    }

    if (npc.role === 'portal_master') {
      this._renderTravelAndPartyTab(body);
    }
  }

  _renderBankStation(body) {
    const s = this.state;
    const zoneDef = this.registry.zones.get(s.zoneId);
    const vault = s.localBank || [];
    const otherVaults = Object.entries(s.allBankCounts || {})
      .filter(([zId, cnt]) => zId !== s.zoneId && cnt > 0)
      .map(([zId, cnt]) => `${this.registry.zones.get(zId)?.name || zId}: ${cnt} stacks`)
      .join(' • ');

    body.innerHTML = `
      <div class="row-card" style="margin-bottom:10px">
        <div class="row-card-title">🏛️ ${this._esc(zoneDef?.name || s.zoneId)} Physical Vault</div>
        <div class="row-card-sub">
          Items are stored locally per city. Withdraw stackables as <strong>Bank Notes (0.01 kg)</strong> for bulk hauling!
          ${otherVaults ? `<br/>Other Regional Vaults: ${this._esc(otherVaults)}` : ''}
        </div>
      </div>

      <div class="section-label">Stored in This City Vault (${vault.length} stacks)</div>
      <div class="list-stack">
        ${
          vault.length === 0
            ? `<div class="row-card-sub">This location's vault is currently empty.</div>`
            : vault
                .map((entry) => {
                  const def = this.registry.items.get(getBaseItemId(entry.itemId));
                  return `
                    <div class="row-card">
                      <div class="row-card-top">
                        <span class="row-card-title">${this._itemLabelHtml(entry.itemId)}</span>
                        <span class="badge badge-gold">x${entry.qty}</span>
                      </div>
                      <div class="row-card-actions">
                        <button type="button" class="btn-hud" data-bank-w="${this._esc(entry.itemId)}" data-qty="1" data-note="0">Withdraw 1</button>
                        <button type="button" class="btn-hud" data-bank-w="${this._esc(entry.itemId)}" data-qty="${entry.qty}" data-note="0">All</button>
                        ${
                          def?.stackable
                            ? `<button type="button" class="btn-primary-sm" data-bank-w="${this._esc(entry.itemId)}" data-qty="${entry.qty}" data-note="1">Withdraw as Note</button>`
                            : ''
                        }
                      </div>
                    </div>
                  `;
                })
                .join('')
        }
      </div>

      <div class="section-label">Deposit or Convert Inventory Items</div>
      <div class="list-stack">
        ${s.inventory.slots
          .map((entry) => {
            const noted = isNoteItemId(entry.itemId);
            const baseId = getBaseItemId(entry.itemId);
            const def = this.registry.items.get(baseId);
            if (!def) return '';
            return `
              <div class="row-card">
                <div class="row-card-top">
                  <span class="row-card-title">${this._itemLabelHtml(entry.itemId)}</span>
                  <span class="badge badge-coin">x${entry.qty}</span>
                </div>
                <div class="row-card-actions">
                  <button type="button" class="btn-hud" data-bank-d="${this._esc(entry.itemId)}" data-qty="1">Deposit 1</button>
                  <button type="button" class="btn-hud" data-bank-d="${this._esc(entry.itemId)}" data-qty="${entry.qty}">Deposit All</button>
                  ${
                    !noted && def.stackable && def.category !== 'cargo'
                      ? `<button type="button" class="btn-primary-sm" data-note-conv="note" data-item="${this._esc(entry.itemId)}" data-qty="${entry.qty}">To Note</button>`
                      : ''
                  }
                  ${
                    noted
                      ? `<button type="button" class="btn-primary-sm" data-note-conv="unnote" data-item="${this._esc(entry.itemId)}" data-qty="${entry.qty}">Un-Note</button>`
                      : ''
                  }
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    `;

    body.querySelectorAll('[data-bank-w]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.BANK_ACTION, {
          mode: 'withdraw',
          itemId: btn.dataset.bankW,
          qty: Number(btn.dataset.qty),
          asNote: btn.dataset.note === '1',
        });
      });
    });

    body.querySelectorAll('[data-bank-d]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.BANK_ACTION, {
          mode: 'deposit',
          itemId: btn.dataset.bankD,
          qty: Number(btn.dataset.qty),
        });
      });
    });

    body.querySelectorAll('[data-note-conv]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.NOTE_ACTION, {
          mode: btn.dataset.noteConv,
          itemId: btn.dataset.item,
          qty: Number(btn.dataset.qty),
        });
      });
    });
  }

  _renderMerchantStation(body, npc) {
    const s = this.state;
    body.innerHTML = `
      <div class="row-card" style="margin-bottom:10px">
        <div class="row-card-top">
          <span class="row-card-title">⚖️ Player-Driven Regional Auction House</span>
          <button type="button" class="btn-primary-sm" id="btn-jump-auction-house">Open Order Book</button>
        </div>
        <div class="row-card-sub">List Buy &amp; Sell orders directly with other players in this zone!</div>
      </div>

      <div class="section-label">Sell Gathered Goods &amp; Gear (Your Silver: ${s.inventory.silver} Ag)</div>
      <div class="list-stack">
        ${
          s.inventory.slots.length === 0
            ? `<div class="row-card-sub">Your bag is empty.</div>`
            : s.inventory.slots
                .map((entry) => {
                  const baseId = getBaseItemId(entry.itemId);
                  const def = this.registry.items.get(baseId);
                  if (!def || def.category === 'cargo') return '';
                  const bonus = npc.regionalBonusItems?.[baseId] || 1.0;
                  const unitPrice = Math.max(
                    1,
                    Math.round((def.value || 5) * (npc.sellMultiplier || 0.7) * bonus)
                  );
                  return `
                    <div class="row-card">
                      <div class="row-card-top">
                        <span class="row-card-title">${this._itemLabelHtml(entry.itemId)} (x${entry.qty})</span>
                        <span class="badge ${bonus > 1.05 ? 'badge-safe' : 'badge-coin'}">${unitPrice} Ag/ea ${bonus > 1.05 ? '• +ARBITRAGE' : ''}</span>
                      </div>
                      <div class="row-card-actions">
                        <button type="button" class="btn-primary-sm" data-sell="${this._esc(entry.itemId)}" data-qty="1">Sell 1</button>
                        <button type="button" class="btn-hud" data-sell="${this._esc(entry.itemId)}" data-qty="${entry.qty}">Sell All (+${unitPrice * entry.qty} Ag)</button>
                      </div>
                    </div>
                  `;
                })
                .join('')
        }
      </div>

      <div class="section-label">Merchant Stock</div>
      <div class="list-stack">
        ${(npc.stock || [])
          .map((itemId) => {
            const def = this.registry.items.get(itemId);
            if (!def) return '';
            const price = Math.max(1, Math.round((def.value || 10) * (npc.buyMultiplier || 1.0)));
            return `
              <div class="row-card">
                <div class="row-card-top">
                  <span class="row-card-title">${def.icon || '⚔️'} ${this._esc(def.name)}</span>
                  <span class="badge badge-gold">${price} Ag</span>
                </div>
                <div class="row-card-sub">${this._esc(def.description || '')}</div>
                <div class="row-card-actions">
                  <button type="button" class="btn-primary-sm" data-buy="${def.id}">Buy (${price} Ag)</button>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    `;

    body.querySelector('#btn-jump-auction-house')?.addEventListener('click', () => {
      this.openDrawer('market');
    });

    body.querySelectorAll('[data-buy]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.MERCHANT_ACTION, {
          mode: 'buy',
          itemId: btn.dataset.buy,
          qty: 1,
        });
      });
    });

    body.querySelectorAll('[data-sell]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.MERCHANT_ACTION, {
          mode: 'sell',
          itemId: btn.dataset.sell,
          qty: Number(btn.dataset.qty),
        });
      });
    });
  }

  _renderCaravanAndOutpostStation(body, npc) {
    const active = this.state.caravanContract;
    let html = `<div class="list-stack">`;

    if (npc.role === 'caravan_origin') {
      for (const c of npc.contracts || []) {
        html += `
          <div class="row-card">
            <div class="row-card-top">
              <span class="row-card-title">📦 ${this._esc(c.name)}</span>
              <span class="badge badge-gold">Reward: ${c.rewardSilver} Ag</span>
            </div>
            <div class="row-card-sub">${this._esc(c.description)} (Deposit: ${c.depositSilver} Ag)</div>
            <div class="row-card-actions">
              ${
                active
                  ? `<button type="button" class="btn-hud btn-hud-warn" id="btn-caravan-abandon">Abandon Active Contract</button>`
                  : `<button type="button" class="btn-primary-sm" data-accept-contract="${c.id}">Sign Manifest &amp; Load Crate</button>`
              }
            </div>
          </div>
        `;
      }
      html += `</div>`;
      body.innerHTML = html;
    } else {
      // Frontier Outpost Quartermaster: Deliver Caravan + Frontier Market
      html += `
        <div class="row-card">
          <div class="row-card-top">
            <span class="row-card-title">🐂 Royal Caravan Delivery Desk</span>
            <span class="badge badge-safe">${active ? 'CRATE READY' : 'NO CONTRACT'}</span>
          </div>
          <div class="row-card-sub">
            ${
              active
                ? `Turn in your Sealed Royal Supply Crate for <strong>+${active.rewardSilver} Silver</strong> and Hauling XP!`
                : `Accept a caravan hauling contract from Caravan Broker Hale in Oakhaven Haven, then ride your Ox here!`
            }
          </div>
          ${
            active
              ? `<div class="row-card-actions"><button type="button" class="btn-primary-sm" id="btn-caravan-deliver">Deliver Supply Crate (+${active.rewardSilver} Ag)</button></div>`
              : ''
          }
        </div>
      </div>`;
      const marketWrap = document.createElement('div');
      body.innerHTML = html;
      body.appendChild(marketWrap);
      this._renderMerchantStation(marketWrap, npc);
    }

    body.querySelectorAll('[data-accept-contract]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.CARAVAN_ACTION, {
          mode: 'accept',
          contractId: btn.dataset.acceptContract,
        });
      });
    });

    body.querySelector('#btn-caravan-deliver')?.addEventListener('click', () => {
      this.network.send(ClientMsg.CARAVAN_ACTION, { mode: 'deliver' });
    });

    body.querySelector('#btn-caravan-abandon')?.addEventListener('click', () => {
      this.network.send(ClientMsg.CARAVAN_ACTION, { mode: 'abandon' });
    });
  }

  _renderTravelAndPartyTab(body) {
    const s = this.state;
    const zones = this.registry.zones.all();
    const party = this.partyState;

    body.innerHTML = `
      <div class="section-label">World Zones &amp; Composable Rules</div>
      <div class="list-stack">
        ${zones
          .map((z) => {
            const isHere = z.id === s.zoneId;
            const r = isHere ? s.zoneRules || z.rules : z.rules;
            const rrr = Math.round(computeCraftingReturnRate(r.craftingBonus || 0) * 100);
            return `
              <div class="row-card">
                <div class="row-card-top">
                  <span class="row-card-title">${this._esc(z.name)}</span>
                  <span class="badge ${r.pvpMode === 'safe' ? 'badge-safe' : r.pvpMode === 'flagged' ? 'badge-flagged' : 'badge-pvp'}">${r.pvpMode.toUpperCase()}</span>
                </div>
                <div class="row-card-sub">
                  Death: ${r.deathRule} • IP Cap: ${r.ipSoftCap || 'Uncapped'} • Mounts: ${r.allowMounts ? 'Yes' : 'No'} • Cosmetics: ${r.allowCosmeticOverrides ? 'Yes' : 'Hidden'} ${rrr ? `• ${rrr}% RRR` : ''}
                </div>
                <div class="row-card-actions">
                  ${
                    isHere
                      ? `<span class="badge badge-gold">Current Location</span>`
                      : `<button type="button" class="btn-primary-sm" data-travel="${z.id}">Travel Here</button>`
                  }
                </div>
              </div>
            `;
          })
          .join('')}
      </div>

      <div class="section-label">Hostile PvP Flag (For Flagged Frontier Zones)</div>
      <div class="row-card">
        <div class="row-card-top">
          <span class="row-card-title">PvP Combat Stance</span>
          <span class="badge ${s.pvpFlagged ? 'badge-pvp' : 'badge-safe'}">${s.pvpFlagged ? 'FLAGGED HOSTILE' : 'PEACEFUL'}</span>
        </div>
        <div class="row-card-actions">
          <button type="button" class="btn-hud" id="btn-toggle-pvp-flag">
            ${s.pvpFlagged ? 'Stand Down (Disable PvP Flag)' : 'Raise Hostile PvP Flag'}
          </button>
        </div>
      </div>

      <div class="section-label">Party &amp; Raid Citadel Difficulty</div>
      <div class="row-card">
        ${
          this.partyInvite
            ? `<div style="margin-bottom:8px">
                <div class="row-card-sub">Pending Invite from <strong>${this._esc(this.partyInvite.inviteFromName)}</strong></div>
                <button type="button" class="btn-primary-sm" id="btn-party-accept">Join Party</button>
              </div>`
            : ''
        }
        ${
          party
            ? `
              <div class="row-card-top">
                <span class="row-card-title">Active Party (${party.members.length}/${this.registry.gameplay?.party?.maxMembers ?? 5})</span>
                <span class="badge badge-gold">Raid: ${party.raidDifficulty.toUpperCase()}</span>
              </div>
              <div class="row-card-sub">
                ${party.members.map((m) => `${this._esc(m.name)} (${m.hp}/${m.maxHp} HP)`).join(' • ')}
              </div>
              <div class="row-card-actions">
                <button type="button" class="btn-hud" data-raid-diff="normal">Normal Raid</button>
                <button type="button" class="btn-hud btn-hud-warn" data-raid-diff="heroic">Heroic Raid (2x Loot)</button>
                <button type="button" class="btn-hud" id="btn-party-leave">Leave Party</button>
              </div>
            `
            : `
              <div class="row-card-sub">Create a party to share XP/loot and toggle Heroic Raid Boss difficulty!</div>
              <div class="row-card-actions">
                <button type="button" class="btn-primary-sm" id="btn-party-create">Form Party</button>
              </div>
            `
        }
      </div>
    `;

    body.querySelectorAll('[data-travel]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.CHANGE_ZONE, { zoneId: btn.dataset.travel });
      });
    });

    body.querySelector('#btn-toggle-pvp-flag')?.addEventListener('click', () => {
      this.network.send(ClientMsg.CHANGE_ZONE, { pvpFlagged: !s.pvpFlagged });
    });

    body.querySelector('#btn-party-create')?.addEventListener('click', () => {
      this.network.send(ClientMsg.PARTY_ACTION, { mode: 'create' });
    });

    body.querySelector('#btn-party-leave')?.addEventListener('click', () => {
      this.network.send(ClientMsg.PARTY_ACTION, { mode: 'leave' });
    });

    body.querySelector('#btn-party-accept')?.addEventListener('click', () => {
      const pid = this.partyInvite?.invitePartyId;
      this.partyInvite = null;
      if (pid) this.network.send(ClientMsg.PARTY_ACTION, { mode: 'join', partyId: pid });
    });

    body.querySelectorAll('[data-raid-diff]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.network.send(ClientMsg.PARTY_ACTION, {
          mode: 'difficulty',
          difficulty: btn.dataset.raidDiff,
        });
      });
    });
  }

  _renderTradeDialog() {
    const container = document.getElementById('trade-dialog-body');
    const t = this.tradeState;
    const s = this.state;
    if (!container || !t?.active || !s) return;

    const myId = s.playerId;
    const partnerId = t.aId === myId ? t.bId : t.aId;
    const partnerName = t.aId === myId ? t.bName : t.aName;
    const myOffer = t.offers?.[myId] || { silver: 0, items: [] };
    const theirOffer = t.offers?.[partnerId] || { silver: 0, items: [] };

    const formatOffer = (offer) => {
      const parts = [];
      if (offer.silver > 0) parts.push(`${offer.silver} Silver`);
      for (const it of offer.items || []) {
        const def = this.registry.items.get(getBaseItemId(it.itemId));
        const qi = this._qualityInfo(it.itemId);
        parts.push(
          `${it.qty}x ${def?.name || it.itemId}${qi ? ` [${qi.label}]` : ''}${isNoteItemId(it.itemId) ? ' (Note)' : ''}`
        );
      }
      return parts.join(', ') || 'Nothing offered yet';
    };

    const disallowedCategories = new Set(
      this.registry.gameplay?.trade?.disallowedCategories || ['cargo'],
    );

    container.innerHTML = `
      <div class="list-stack">
        <div class="row-card">
          <div class="row-card-top">
            <span class="row-card-title">Your Offer</span>
            <span class="badge ${t.confirmed?.[myId] ? 'badge-safe' : 'badge-coin'}">${t.confirmed?.[myId] ? 'CONFIRMED' : 'EDITING'}</span>
          </div>
          <div class="row-card-sub">${this._esc(formatOffer(myOffer))}</div>
          <div class="row-card-actions">
            <button type="button" class="btn-hud" id="btn-trade-add-silver">+25 Silver</button>
            <button type="button" class="btn-hud" id="btn-trade-clear-offer">Reset Offer</button>
          </div>
        </div>

        <div class="row-card">
          <div class="row-card-top">
            <span class="row-card-title">${this._esc(partnerName)}'s Offer</span>
            <span class="badge ${t.confirmed?.[partnerId] ? 'badge-safe' : 'badge-coin'}">${t.confirmed?.[partnerId] ? 'CONFIRMED' : 'WAITING'}</span>
          </div>
          <div class="row-card-sub">${this._esc(formatOffer(theirOffer))}</div>
        </div>

        <div class="section-label">Click Bag Item to Add to Offer</div>
        <div class="inv-grid">
          ${s.inventory.slots
            .map((entry) => {
              const def = this.registry.items.get(getBaseItemId(entry.itemId));
              const qi = this._qualityInfo(entry.itemId);
              const untradeable =
                !def || def.tradeable === false || disallowedCategories.has(def.category);
              return `
                <button type="button" class="inv-cell" ${untradeable ? 'disabled title="Untradeable item"' : `data-trade-item="${this._esc(entry.itemId)}"`}>
                  ${qi ? `<span class="inv-quality-tag ${qi.key}">${this._esc(qi.short)}</span>` : ''}
                  <span class="slot-icon">${def?.icon || '📦'}</span>
                  <span class="inv-name">${this._esc(def?.name || entry.itemId)} (x${entry.qty})${untradeable ? ' 🔒' : ''}</span>
                </button>
              `;
            })
            .join('')}
        </div>

        <div class="row-card-actions" style="justify-content:flex-end">
          <button type="button" class="btn-primary-sm" id="btn-trade-confirm" autofocus>Lock &amp; Confirm Trade</button>
        </div>
      </div>
    `;

    container.querySelector('#btn-trade-add-silver')?.addEventListener('click', () => {
      this.network.send(ClientMsg.TRADE_ACTION, {
        mode: 'offer',
        silver: (myOffer.silver || 0) + 25,
        items: myOffer.items,
      });
    });

    container.querySelector('#btn-trade-clear-offer')?.addEventListener('click', () => {
      this.network.send(ClientMsg.TRADE_ACTION, { mode: 'offer', silver: 0, items: [] });
    });

    container.querySelectorAll('[data-trade-item]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const itemId = btn.dataset.tradeItem;
        const nextItems = structuredClone(myOffer.items || []);
        const found = nextItems.find((x) => x.itemId === itemId);
        if (found) found.qty += 1;
        else nextItems.push({ itemId, qty: 1 });
        this.network.send(ClientMsg.TRADE_ACTION, {
          mode: 'offer',
          silver: myOffer.silver,
          items: nextItems,
        });
      });
    });

    container.querySelector('#btn-trade-confirm')?.addEventListener('click', () => {
      this.network.send(ClientMsg.TRADE_ACTION, { mode: 'confirm' });
    });
  }

  showToast(message, tone = 'info') {
    const stack = document.getElementById('toast-stack');
    if (!stack || !message) return;
    const el = document.createElement('div');
    el.className = `toast-item ${tone}`;
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(() => el.remove(), 3400);
  }

  _appendChatLine({ sender, text, system }) {
    const feed = document.getElementById('chat-messages');
    if (!feed) return;
    const row = document.createElement('div');
    row.className = `chat-line ${system ? 'system' : ''}`;
    row.innerHTML = `<span class="chat-sender">[${this._esc(sender || 'Realm')}]</span> ${this._esc(text)}`;
    feed.appendChild(row);
    while (feed.children.length > 45) feed.firstChild.remove();
    feed.scrollTop = feed.scrollHeight;
  }

  _esc(str) {
    return String(str || '').replace(/[&<>"']/g, (ch) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])
    );
  }
}
