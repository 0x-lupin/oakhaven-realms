import { GameEvents, ServerMsg } from '../../shared/core/Protocol.js';
import {
  distance2D,
  fromNoteItemId,
  getBaseItemId,
  isNoteItemId,
  toNoteItemId,
} from '../../shared/rules/Formulas.js';
import {
  addItemToContainer,
  computeTotalWeight,
  countItemInContainer,
  grantSkillXp,
  removeItemFromContainer,
} from './InventoryHelper.js';

/**
 * Authoritative Economy & Transporting System:
 * 1. Location-keyed City Banks (`Banks.byLocation[zoneId]`)
 * 2. RuneScape-style Item Noting / Un-noting (`note:<itemId>` weightless paper notes)
 * 3. Regional NPC Markets with hauling arbitrage multipliers
 * 4. Caravan Hauling Contracts (heavy supply crates hauled between zones)
 * 5. Two-Phase Atomic Player-to-Player Trading with item aggregation & proximity checks
 */
export class EconomySystem {
  constructor({
    ecs,
    registry,
    events = null,
    worldState = null,
    notifyPlayer,
    sendToPlayer,
    syncPrivateState,
  }) {
    this.ecs = ecs;
    this.registry = registry;
    this.events = events;
    this.worldState = worldState;
    this.notifyPlayer = notifyPlayer;
    this.sendToPlayer = sendToPlayer;
    this.syncPrivateState = syncPrivateState;
    /** @type {Map<string, any>} tradeId -> session */
    this._trades = new Map();
    this._nextTradeId = 1;

    if (this.events) {
      this.events.on(GameEvents.PLAYER_ZONE_CHANGED, ({ playerId, zoneId }) => {
        if (zoneId) {
          this.cancelTradesForPlayer(playerId, 'Trade cancelled — player changed zones.');
        }
      });
      this.events.on(GameEvents.ENTITY_DIED, ({ victimId }) => {
        if (victimId && this.ecs.hasComponents(victimId, ['Player'])) {
          this.cancelTradesForPlayer(victimId, 'Trade cancelled — player was knocked down.');
        }
      });
      this.events.on(GameEvents.PLAYER_LEFT, ({ playerId }) => {
        this.cleanupPlayer(playerId);
      });
    }
  }

  _getTradeConfig() {
    return this.registry.gameplay?.trade || {
      maxDistance: 10,
      requestExpiryMs: 30000,
      disallowedCategories: ['cargo'],
    };
  }

  _findNearbyNpc(playerId, allowedRoles) {
    const pTf = this.ecs.getComponent(playerId, 'Transform');
    if (!pTf) return null;
    for (const nid of this.ecs.query(['Npc', 'Transform'])) {
      const npc = this.ecs.getComponent(nid, 'Npc');
      const tf = this.ecs.getComponent(nid, 'Transform');
      if (tf.zoneId !== pTf.zoneId) continue;
      if (!allowedRoles.includes(npc.role)) continue;
      if (distance2D(pTf.x, pTf.z, tf.x, tf.z) <= (npc.interactRange || 4.2) + 1.4) {
        return this.registry.npcs.get(npc.npcId);
      }
    }
    return null;
  }

  /**
   * Deposit or withdraw from the player's location-keyed vault in `tf.zoneId`.
   */
  handleBankAction(playerId, { mode, itemId, qty = 1, asNote = false } = {}) {
    const banker = this._findNearbyNpc(playerId, ['banker']);
    if (!banker) {
      this.notifyPlayer?.(playerId, 'Move closer to a Vaultkeeper to access this location bank.', 'warn');
      return { ok: false, reason: 'Not near a banker' };
    }

    const pTf = this.ecs.getComponent(playerId, 'Transform');
    const inv = this.ecs.getComponent(playerId, 'Inventory');
    const equip = this.ecs.getComponent(playerId, 'Equipment');
    const banks = this.ecs.getComponent(playerId, 'Banks');
    const amount = Math.max(1, Math.floor(Number(qty) || 1));
    const maxBankSlots = this.registry.gameplay?.inventory?.maxBankSlots ?? 96;

    if (!banks.byLocation[pTf.zoneId]) {
      banks.byLocation[pTf.zoneId] = [];
    }
    const localVault = banks.byLocation[pTf.zoneId];

    if (mode === 'deposit') {
      const have = countItemInContainer(inv.slots, itemId);
      const moveQty = Math.min(have, amount);
      if (moveQty <= 0) return { ok: false, reason: 'Item not in inventory' };

      const baseId = fromNoteItemId(itemId);
      const added = addItemToContainer(localVault, baseId, moveQty, this.registry, maxBankSlots);
      if (!added.ok) return added;
      removeItemFromContainer(inv.slots, itemId, moveQty);
    } else if (mode === 'withdraw') {
      const baseId = fromNoteItemId(itemId);
      const have = countItemInContainer(localVault, baseId);
      const moveQty = Math.min(have, amount);
      if (moveQty <= 0) return { ok: false, reason: 'Item not in this city vault' };

      const baseDef = this.registry.items.get(baseId);
      const withdrawId = asNote && baseDef?.stackable ? toNoteItemId(baseId) : baseId;
      const added = addItemToContainer(inv.slots, withdrawId, moveQty, this.registry);
      if (!added.ok) {
        this.notifyPlayer?.(playerId, added.reason, 'warn');
        return added;
      }
      removeItemFromContainer(localVault, baseId, moveQty);
    } else {
      return { ok: false, reason: 'Invalid bank mode' };
    }

    inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);
    this.syncPrivateState?.(playerId);
    return { ok: true };
  }

  /**
   * Convert inventory stackable items <-> weightless Bank Notes (`note:<itemId>`) near any Banker.
   */
  handleNoteAction(playerId, { mode, itemId, qty = 1 } = {}) {
    const banker = this._findNearbyNpc(playerId, ['banker']);
    if (!banker) {
      this.notifyPlayer?.(playerId, 'Visit a City Vaultkeeper to exchange Bank Notes.', 'warn');
      return { ok: false, reason: 'Not near a banker' };
    }
    const inv = this.ecs.getComponent(playerId, 'Inventory');
    const equip = this.ecs.getComponent(playerId, 'Equipment');
    const amount = Math.max(1, Math.floor(Number(qty) || 1));

    if (mode === 'note') {
      if (isNoteItemId(itemId)) return { ok: false, reason: 'Already noted' };
      const def = this.registry.items.get(itemId);
      if (!def?.stackable || def.category === 'cargo') {
        return { ok: false, reason: 'Only stackable trade goods can be converted to Bank Notes' };
      }
      const moveQty = Math.min(amount, countItemInContainer(inv.slots, itemId));
      if (moveQty <= 0) return { ok: false, reason: 'None in inventory' };
      removeItemFromContainer(inv.slots, itemId, moveQty);
      addItemToContainer(inv.slots, toNoteItemId(itemId), moveQty, this.registry);
      this.notifyPlayer?.(playerId, `Converted ${moveQty}x ${def.name} into Bank Notes (0.01 kg/ea)`, 'success');
    } else if (mode === 'unnote') {
      if (!isNoteItemId(itemId)) return { ok: false, reason: 'Item is not a Bank Note' };
      const baseId = fromNoteItemId(itemId);
      const moveQty = Math.min(amount, countItemInContainer(inv.slots, itemId));
      if (moveQty <= 0) return { ok: false, reason: 'No notes in inventory' };
      removeItemFromContainer(inv.slots, itemId, moveQty);
      const added = addItemToContainer(inv.slots, baseId, moveQty, this.registry);
      if (!added.ok) {
        addItemToContainer(inv.slots, itemId, moveQty, this.registry);
        return added;
      }
      const def = this.registry.items.get(baseId);
      this.notifyPlayer?.(playerId, `Redeemed ${moveQty}x ${def?.name || baseId}`, 'success');
    } else {
      return { ok: false, reason: 'Invalid note mode' };
    }

    inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);
    this.syncPrivateState?.(playerId);
    return { ok: true };
  }

  /**
   * Regional NPC Market Buy / Sell with frontier hauling arbitrage bonuses.
   */
  handleMerchantAction(playerId, { mode, itemId, qty = 1 } = {}) {
    const merchant = this._findNearbyNpc(playerId, ['merchant', 'caravan_dest']);
    if (!merchant) {
      this.notifyPlayer?.(playerId, 'Move closer to a Market Merchant.', 'warn');
      return { ok: false, reason: 'Not near a merchant' };
    }

    const inv = this.ecs.getComponent(playerId, 'Inventory');
    const equip = this.ecs.getComponent(playerId, 'Equipment');
    const amount = Math.max(1, Math.min(99, Math.floor(Number(qty) || 1)));

    if (mode === 'buy') {
      if (!(merchant.stock || []).includes(itemId)) {
        return { ok: false, reason: 'Merchant does not stock that item' };
      }
      const def = this.registry.items.get(itemId);
      const unitPrice = Math.max(1, Math.round((def.value || 10) * (merchant.buyMultiplier || 1.0)));
      const totalCost = unitPrice * amount;
      if ((inv.silver || 0) < totalCost) {
        this.notifyPlayer?.(playerId, `Need ${totalCost} Silver (have ${inv.silver})`, 'warn');
        return { ok: false, reason: 'Not enough Silver' };
      }
      const added = addItemToContainer(inv.slots, itemId, amount, this.registry);
      if (!added.ok) {
        this.notifyPlayer?.(playerId, added.reason, 'warn');
        return added;
      }
      inv.silver -= totalCost;
      this.notifyPlayer?.(playerId, `Purchased ${amount}x ${def.name} for ${totalCost} Silver`, 'success');
    } else if (mode === 'sell') {
      const have = countItemInContainer(inv.slots, itemId);
      const sellQty = Math.min(have, amount);
      if (sellQty <= 0) return { ok: false, reason: 'Item not in inventory' };

      const baseId = getBaseItemId(itemId);
      const def = this.registry.items.get(baseId);
      if (!def || def.category === 'cargo') {
        return { ok: false, reason: 'Contract cargo must be delivered to the Caravan Receiver' };
      }
      const regionalBonus = merchant.regionalBonusItems?.[baseId] || 1.0;
      const unitPrice = Math.max(
        1,
        Math.round((def.value || 5) * (merchant.sellMultiplier || 0.7) * regionalBonus)
      );
      const payout = unitPrice * sellQty;
      removeItemFromContainer(inv.slots, itemId, sellQty);
      inv.silver = (inv.silver || 0) + payout;
      const bonusTag = regionalBonus > 1.05 ? ' (Regional Arbitrage Bonus!)' : '';
      this.notifyPlayer?.(
        playerId,
        `Sold ${sellQty}x ${def.name} for +${payout} Silver${bonusTag}`,
        'success'
      );
    } else {
      return { ok: false, reason: 'Invalid merchant mode' };
    }

    inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);
    this.syncPrivateState?.(playerId);
    return { ok: true };
  }

  /**
   * Caravan Hauling Contracts: accept heavy cargo in origin city -> deliver in destination zone.
   */
  handleCaravanAction(playerId, { mode, contractId = 'contract_wilds_supply' } = {}) {
    const player = this.ecs.getComponent(playerId, 'Player');
    const inv = this.ecs.getComponent(playerId, 'Inventory');
    const equip = this.ecs.getComponent(playerId, 'Equipment');
    const skills = this.ecs.getComponent(playerId, 'Skills');
    const pTf = this.ecs.getComponent(playerId, 'Transform');

    if (mode === 'accept') {
      const broker = this._findNearbyNpc(playerId, ['caravan_origin']);
      if (!broker) {
        this.notifyPlayer?.(playerId, 'Speak with Caravan Broker Hale in Oakhaven to sign a contract.', 'warn');
        return { ok: false, reason: 'Not near caravan broker' };
      }
      if (player.caravanContract) {
        this.notifyPlayer?.(playerId, 'You already have an active caravan contract!', 'warn');
        return { ok: false, reason: 'Already on contract' };
      }
      const contract = (broker.contracts || []).find((c) => c.id === contractId) || broker.contracts?.[0];
      if (!contract) return { ok: false, reason: 'Contract unavailable' };

      if ((inv.silver || 0) < contract.depositSilver) {
        this.notifyPlayer?.(playerId, `Requires ${contract.depositSilver} Silver cargo deposit`, 'warn');
        return { ok: false, reason: 'Insufficient deposit silver' };
      }
      const added = addItemToContainer(inv.slots, contract.cargoItemId, contract.cargoQty, this.registry);
      if (!added.ok) return added;

      inv.silver -= contract.depositSilver;
      player.caravanContract = { ...contract, acceptedAt: Date.now() };
      inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);
      this.notifyPlayer?.(
        playerId,
        `Contract signed! Mount your Transport Ox and haul the 65 kg Supply Crate to Whispering Wilds Outpost.`,
        'success'
      );
      this.syncPrivateState?.(playerId);
      return { ok: true };
    }

    if (mode === 'deliver') {
      const receiver = this._findNearbyNpc(playerId, ['caravan_dest']);
      const contract = player.caravanContract;
      if (!contract) {
        return { ok: false, reason: 'No active caravan contract' };
      }
      if (!receiver || pTf.zoneId !== contract.destZoneId) {
        this.notifyPlayer?.(
          playerId,
          'Bring the crate to Quartermaster Senna at the Whispering Wilds Frontier Outpost!',
          'warn'
        );
        return { ok: false, reason: 'Not at destination quartermaster' };
      }
      if (countItemInContainer(inv.slots, contract.cargoItemId) < contract.cargoQty) {
        return { ok: false, reason: 'Missing Sealed Royal Supply Crate!' };
      }

      removeItemFromContainer(inv.slots, contract.cargoItemId, contract.cargoQty);
      inv.silver = (inv.silver || 0) + contract.rewardSilver;
      player.caravanContract = null;
      inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);
      const xpRes = grantSkillXp(skills.xp, 'hauling', contract.rewardXp || 95);

      this.notifyPlayer?.(
        playerId,
        `Caravan Delivered! Earned +${contract.rewardSilver} Silver & +${xpRes.gained} Hauling XP!`,
        'levelup'
      );
      this.syncPrivateState?.(playerId);
      return { ok: true, rewardSilver: contract.rewardSilver };
    }

    if (mode === 'abandon') {
      if (!player.caravanContract) return { ok: false, reason: 'No contract' };
      removeItemFromContainer(inv.slots, player.caravanContract.cargoItemId, player.caravanContract.cargoQty);
      player.caravanContract = null;
      inv.currentWeight = computeTotalWeight(inv.slots, equip, this.registry);
      this.notifyPlayer?.(playerId, 'Caravan contract abandoned.', 'info');
      this.syncPrivateState?.(playerId);
      return { ok: true };
    }

    return { ok: false, reason: 'Unknown caravan action' };
  }

  _areValidTradePartners(aId, bId) {
    if (!aId || !bId || aId === bId) return false;
    const req = ['Player', 'Transform', 'CombatState', 'Inventory'];
    if (!this.ecs.hasComponents(aId, req) || !this.ecs.hasComponents(bId, req)) return false;
    const aCombat = this.ecs.getComponent(aId, 'CombatState');
    const bCombat = this.ecs.getComponent(bId, 'CombatState');
    if (!aCombat?.alive || !bCombat?.alive) return false;
    const aTf = this.ecs.getComponent(aId, 'Transform');
    const bTf = this.ecs.getComponent(bId, 'Transform');
    if (!aTf || !bTf || aTf.zoneId !== bTf.zoneId) return false;
    const maxDist = this._getTradeConfig().maxDistance ?? 10;
    return distance2D(aTf.x, aTf.z, bTf.x, bTf.z) <= maxDist;
  }

  _isItemTradeable(itemId) {
    if (typeof itemId !== 'string' || !itemId) {
      return { ok: false, reason: 'Invalid item' };
    }
    const noted = isNoteItemId(itemId);
    const baseId = getBaseItemId(itemId);
    const def = this.registry.items.get(baseId);
    if (!def) {
      return { ok: false, reason: 'Unknown item' };
    }
    const disallowed = this._getTradeConfig().disallowedCategories || ['cargo'];
    if (def.tradeable === false || disallowed.includes(def.category)) {
      return { ok: false, reason: `${def.name} cannot be traded` };
    }
    if (noted && !def.stackable) {
      return { ok: false, reason: 'Invalid bank note' };
    }
    return { ok: true, def };
  }

  _aggregateOfferItems(rawItems) {
    /** @type {Map<string, number>} */
    const agg = new Map();
    for (const entry of Array.isArray(rawItems) ? rawItems : []) {
      const itemId = typeof entry?.itemId === 'string' ? entry.itemId : '';
      const qty = Math.floor(Number(entry?.qty) || 0);
      if (!itemId || qty <= 0) continue;
      agg.set(itemId, (agg.get(itemId) || 0) + qty);
    }
    return agg;
  }

  /**
   * Two-Phase Atomic Player-to-Player Trading between two players in the same zone.
   */
  handleTradeAction(playerId, payload = {}) {
    const { mode } = payload;
    const now = Date.now();
    const cfg = this._getTradeConfig();

    if (mode === 'request') {
      const targetId = payload.targetId;
      if (!targetId || targetId === playerId || !this.ecs.hasComponents(targetId, ['Player'])) {
        return { ok: false, reason: 'Invalid trade partner' };
      }
      if (this._findActiveTrade(playerId) || this._findActiveTrade(targetId)) {
        this.notifyPlayer?.(playerId, 'One of you is already in an active trade.', 'warn');
        return { ok: false, reason: 'Already in an active trade' };
      }
      if (!this._areValidTradePartners(playerId, targetId)) {
        this.notifyPlayer?.(playerId, 'Move closer to trade with that player.', 'warn');
        return { ok: false, reason: 'Too far to trade' };
      }

      // Replace any previous outgoing pending request from this requester
      for (const existing of [...this._trades.values()]) {
        if (existing.status === 'pending' && existing.aId === playerId) {
          this._trades.delete(existing.tradeId);
          this.sendToPlayer?.(existing.bId, ServerMsg.TRADE_STATE, { active: false, pending: false });
        }
      }

      const tradeId = `tr_${this._nextTradeId++}`;
      const pA = this.ecs.getComponent(playerId, 'Player');
      const pB = this.ecs.getComponent(targetId, 'Player');
      const aTf = this.ecs.getComponent(playerId, 'Transform');
      const expiresAt = now + (cfg.requestExpiryMs ?? 30000);
      const session = {
        tradeId,
        aId: playerId,
        bId: targetId,
        aName: pA.name,
        bName: pB.name,
        zoneId: aTf.zoneId,
        status: 'pending',
        createdAt: now,
        expiresAt,
        offers: {
          [playerId]: { silver: 0, items: [] },
          [targetId]: { silver: 0, items: [] },
        },
        confirmed: { [playerId]: false, [targetId]: false },
      };
      this._trades.set(tradeId, session);

      this.sendToPlayer?.(targetId, ServerMsg.TRADE_STATE, {
        active: false,
        pending: true,
        incoming: true,
        tradeId,
        fromId: playerId,
        fromName: pA.name,
        expiresAt,
      });
      this.notifyPlayer?.(targetId, `${pA.name} wants to trade with you.`, 'info');

      this.sendToPlayer?.(playerId, ServerMsg.TRADE_STATE, {
        active: false,
        pending: true,
        incoming: false,
        tradeId,
        toId: targetId,
        toName: pB.name,
        expiresAt,
      });
      this.notifyPlayer?.(playerId, `Trade request sent to ${pB.name}.`, 'info');
      return { ok: true, tradeId, status: 'pending' };
    }

    if (mode === 'accept') {
      let session = payload.tradeId ? this._trades.get(payload.tradeId) : null;
      if (!session) {
        // Resolve latest unexpired pending trade targeting playerId
        for (const candidate of this._trades.values()) {
          if (
            candidate.status === 'pending' &&
            candidate.bId === playerId &&
            now < candidate.expiresAt
          ) {
            if (!session || candidate.createdAt > session.createdAt) {
              session = candidate;
            }
          }
        }
      }

      if (!session || session.status !== 'pending' || session.bId !== playerId) {
        return { ok: false, reason: 'No pending trade request found' };
      }
      if (now >= session.expiresAt) {
        this._closeTradeSession(session, 'Trade request expired.');
        return { ok: false, reason: 'Trade request expired' };
      }
      if (
        this._findActiveTrade(session.aId) ||
        this._findActiveTrade(session.bId) ||
        !this._areValidTradePartners(session.aId, session.bId)
      ) {
        this._closeTradeSession(session, 'Trade partner unavailable or out of range.');
        return { ok: false, reason: 'Trade partner unavailable or out of range' };
      }

      // Clear any other pending trades involving either participant
      for (const other of [...this._trades.values()]) {
        if (other.tradeId === session.tradeId || other.status !== 'pending') continue;
        if (
          other.aId === session.aId ||
          other.bId === session.aId ||
          other.aId === session.bId ||
          other.bId === session.bId
        ) {
          this._closeTradeSession(other, null);
        }
      }

      session.status = 'active';
      this._syncTrade(session);
      return { ok: true, tradeId: session.tradeId, status: 'active' };
    }

    if (mode === 'decline' || mode === 'cancel') {
      let session = null;
      if (payload.tradeId) {
        const byId = this._trades.get(payload.tradeId);
        if (byId && (byId.aId === playerId || byId.bId === playerId)) {
          session = byId;
        }
      }
      if (!session) session = this._findActiveTrade(playerId);
      if (!session) session = this._findAnyTrade(playerId);
      if (!session) return { ok: false, reason: 'No trade session found' };

      const msg =
        mode === 'decline' && session.status === 'pending'
          ? 'Trade request declined.'
          : 'Trade cancelled.';
      this._closeTradeSession(session, msg);
      return { ok: true };
    }

    const session = this._findActiveTrade(playerId);
    if (!session) return { ok: false, reason: 'No active trade session' };

    if (!this._areValidTradePartners(session.aId, session.bId)) {
      this._closeTradeSession(session, 'Trade cancelled — moved out of range.');
      return { ok: false, reason: 'Trade cancelled — out of range' };
    }

    if (mode === 'offer') {
      const inv = this.ecs.getComponent(playerId, 'Inventory');
      const silver = Math.max(
        0,
        Math.min(inv.silver || 0, Math.floor(Number(payload.silver) || 0))
      );
      const aggregated = this._aggregateOfferItems(payload.items);
      const cleanItems = [];

      for (const [itemId, totalRequested] of aggregated.entries()) {
        const check = this._isItemTradeable(itemId);
        if (!check.ok) {
          this.notifyPlayer?.(playerId, check.reason, 'warn');
          return check;
        }
        const available = countItemInContainer(inv.slots, itemId);
        const qty = Math.min(available, totalRequested);
        if (qty > 0) {
          cleanItems.push({ itemId, qty });
        }
      }

      session.offers[playerId] = { silver, items: cleanItems };
      session.confirmed[session.aId] = false;
      session.confirmed[session.bId] = false;
      this._syncTrade(session);
      return { ok: true };
    }

    if (mode === 'confirm') {
      session.confirmed[playerId] = true;
      if (session.confirmed[session.aId] && session.confirmed[session.bId]) {
        const res = this._executeAtomicTrade(session);
        this._trades.delete(session.tradeId);
        this.sendToPlayer?.(session.aId, ServerMsg.TRADE_STATE, {
          active: false,
          pending: false,
          completed: res.ok,
        });
        this.sendToPlayer?.(session.bId, ServerMsg.TRADE_STATE, {
          active: false,
          pending: false,
          completed: res.ok,
        });
        return res;
      }
      this._syncTrade(session);
      return { ok: true };
    }

    return { ok: false, reason: 'Unknown trade mode' };
  }

  _executeAtomicTrade(session) {
    if (!this._areValidTradePartners(session.aId, session.bId)) {
      const reason = 'Trade partner moved out of range or is unavailable';
      this.notifyPlayer?.(session.aId, reason, 'warn');
      this.notifyPlayer?.(session.bId, reason, 'warn');
      return { ok: false, reason };
    }

    const invA = this.ecs.getComponent(session.aId, 'Inventory');
    const invB = this.ecs.getComponent(session.bId, 'Inventory');
    const eqA = this.ecs.getComponent(session.aId, 'Equipment');
    const eqB = this.ecs.getComponent(session.bId, 'Equipment');
    const offA = session.offers[session.aId] || { silver: 0, items: [] };
    const offB = session.offers[session.bId] || { silver: 0, items: [] };

    const fail = (reason) => {
      this.notifyPlayer?.(session.aId, `Trade failed: ${reason}`, 'warn');
      this.notifyPlayer?.(session.bId, `Trade failed: ${reason}`, 'warn');
      return { ok: false, reason };
    };

    const silverA = Math.floor(Number(offA.silver) || 0);
    const silverB = Math.floor(Number(offB.silver) || 0);
    if (silverA < 0 || silverB < 0 || (invA.silver || 0) < silverA || (invB.silver || 0) < silverB) {
      return fail('Insufficient silver');
    }

    const aggA = this._aggregateOfferItems(offA.items);
    const aggB = this._aggregateOfferItems(offB.items);

    for (const [itemId, qty] of aggA.entries()) {
      const check = this._isItemTradeable(itemId);
      if (!check.ok) return fail(check.reason);
      if (countItemInContainer(invA.slots, itemId) < qty) return fail('Missing offered item');
    }
    for (const [itemId, qty] of aggB.entries()) {
      const check = this._isItemTradeable(itemId);
      if (!check.ok) return fail(check.reason);
      if (countItemInContainer(invB.slots, itemId) < qty) return fail('Missing offered item');
    }

    // Clone slots first to ensure rollback safety if either bag overflows
    const nextA = structuredClone(invA.slots);
    const nextB = structuredClone(invB.slots);

    for (const [itemId, qty] of aggA.entries()) {
      if (!removeItemFromContainer(nextA, itemId, qty)) return fail('Missing offered item');
    }
    for (const [itemId, qty] of aggB.entries()) {
      if (!removeItemFromContainer(nextB, itemId, qty)) return fail('Missing offered item');
    }

    for (const [itemId, qty] of aggB.entries()) {
      const r = addItemToContainer(nextA, itemId, qty, this.registry);
      if (!r.ok) return fail(r.reason || 'Inventory full');
    }
    for (const [itemId, qty] of aggA.entries()) {
      const r = addItemToContainer(nextB, itemId, qty, this.registry);
      if (!r.ok) return fail(r.reason || 'Inventory full');
    }

    invA.slots = nextA;
    invB.slots = nextB;
    invA.silver = invA.silver - silverA + silverB;
    invB.silver = invB.silver - silverB + silverA;
    invA.currentWeight = computeTotalWeight(invA.slots, eqA, this.registry);
    invB.currentWeight = computeTotalWeight(invB.slots, eqB, this.registry);

    this.notifyPlayer?.(session.aId, `Trade completed with ${session.bName}!`, 'success');
    this.notifyPlayer?.(session.bId, `Trade completed with ${session.aName}!`, 'success');
    this.worldState?.recordLedgerEvent({
      kind: 'p2p_trade',
      tradeId: session.tradeId,
      zoneId: session.zoneId,
      aId: session.aId,
      aName: session.aName,
      bId: session.bId,
      bName: session.bName,
      aOffer: offA,
      bOffer: offB,
    });

    this.syncPrivateState?.(session.aId);
    this.syncPrivateState?.(session.bId);
    return { ok: true };
  }

  update(now = Date.now()) {
    for (const session of [...this._trades.values()]) {
      if (session.status === 'pending') {
        if (now >= session.expiresAt) {
          this._closeTradeSession(session, 'Trade request expired.');
        }
      } else if (session.status === 'active') {
        if (!this._areValidTradePartners(session.aId, session.bId)) {
          this._closeTradeSession(session, 'Trade cancelled — moved out of range.');
        }
      }
    }
  }

  cancelTradesForPlayer(playerId, reason = null) {
    for (const session of [...this._trades.values()]) {
      if (session.aId === playerId || session.bId === playerId) {
        this._closeTradeSession(session, reason);
      }
    }
  }

  _closeTradeSession(session, reason = null) {
    if (!session || !this._trades.has(session.tradeId)) return;
    this._trades.delete(session.tradeId);
    this.sendToPlayer?.(session.aId, ServerMsg.TRADE_STATE, { active: false, pending: false });
    this.sendToPlayer?.(session.bId, ServerMsg.TRADE_STATE, { active: false, pending: false });
    if (reason) {
      this.notifyPlayer?.(session.aId, reason, 'info');
      this.notifyPlayer?.(session.bId, reason, 'info');
    }
  }

  _findActiveTrade(playerId) {
    for (const s of this._trades.values()) {
      if (s.status === 'active' && (s.aId === playerId || s.bId === playerId)) return s;
    }
    return null;
  }

  _findAnyTrade(playerId) {
    for (const s of this._trades.values()) {
      if (s.aId === playerId || s.bId === playerId) return s;
    }
    return null;
  }

  _syncTrade(session) {
    const payload = { active: true, pending: false, ...session };
    this.sendToPlayer?.(session.aId, ServerMsg.TRADE_STATE, payload);
    this.sendToPlayer?.(session.bId, ServerMsg.TRADE_STATE, payload);
  }

  cleanupPlayer(playerId) {
    this.cancelTradesForPlayer(playerId, 'Trade cancelled — partner disconnected.');
  }
}
