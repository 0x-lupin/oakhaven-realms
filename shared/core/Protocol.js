/**
 * Network protocol message contracts and EventBus event constants.
 * Notice: ClientMsg types are strictly PLAYER INTENTS — never authoritative state mutations.
 */

export const ClientMsg = Object.freeze({
  JOIN: 'c:join',
  AUTH_LINK: 'c:auth_link',       // { idToken, saveCurrent }
  INPUT: 'c:input',               // { seq, dirX, dirZ, yaw, dt }
  USE_SKILL: 'c:use_skill',       // { skillId, targetId, aimX, aimZ }
  INTERACT: 'c:interact',         // { entityId } (gather node, open NPC station, loot bag)
  EQUIP: 'c:equip',               // { invIndex } or { itemId }
  UNEQUIP: 'c:unequip',           // { slot }
  SET_COSMETIC: 'c:set_cosmetic', // { slot, itemId | null }
  TOGGLE_MOUNT: 'c:toggle_mount', // {}
  USE_CONSUMABLE: 'c:consume',    // { itemId }
  CRAFT: 'c:craft',               // { recipeId, count }
  BANK_ACTION: 'c:bank',          // { mode: 'deposit'|'withdraw', itemId, qty, asNote }
  NOTE_ACTION: 'c:note',          // { mode: 'note'|'unnote', itemId, qty }
  MERCHANT_ACTION: 'c:merchant',  // { mode: 'buy'|'sell', itemId, qty }
  CARAVAN_ACTION: 'c:caravan',    // { mode: 'accept'|'deliver'|'abandon', contractId }
  TRADE_ACTION: 'c:trade',        // { mode: 'request'|'accept'|'offer'|'confirm'|'cancel', ... }
  PARTY_ACTION: 'c:party',        // { mode: 'create'|'invite'|'join'|'leave'|'difficulty', ... }
  CHANGE_ZONE: 'c:change_zone',   // { zoneId }
  TOGGLE_SIEGE: 'c:toggle_siege', // { zoneId } (live composable zoneRules event trigger)
  CHAT: 'c:chat',                 // { text }
  PING: 'c:ping',                 // { t }
});

export const ServerMsg = Object.freeze({
  WELCOME: 's:welcome',
  SNAPSHOT: 's:snapshot',               // Full zone keyframe + player self state
  DELTA_SNAPSHOT: 's:delta_snapshot',   // Delta entities + removedIds + ackSeq
  PRIVATE_STATE: 's:private_state',     // Authoritative inventory, gear, skills, bank, caravan
  COMBAT_EVENT: 's:combat_event',       // Damage/heal/status/kill visual feedback
  TELEGRAPH_EVENT: 's:telegraph_event', // Ground AoE / boss slam visual ring
  ZONE_RULES_SYNC: 's:zone_rules',      // Live runtime zone rules update
  TRADE_STATE: 's:trade_state',         // Active P2P trade window state
  PARTY_STATE: 's:party_state',         // Party roster & raid difficulty
  TOAST: 's:toast',                     // Non-blocking notification
  CHAT: 's:chat',                       // Chat / system broadcast
  PONG: 's:pong',
});

export const GameEvents = Object.freeze({
  PLAYER_JOINED: 'game:player_joined',
  PLAYER_LEFT: 'game:player_left',
  PLAYER_ZONE_CHANGED: 'game:player_zone_changed',
  LOADOUT_CHANGED: 'game:loadout_changed',
  COMBAT_HIT: 'game:combat_hit',
  ENTITY_DIED: 'game:entity_died',
  NODE_HARVESTED: 'game:node_harvested',
  ITEM_CRAFTED: 'game:item_crafted',
  ZONE_RULES_UPDATED: 'game:zone_rules_updated',
});

const MAX_PACKET_LENGTH = 65536;

export function encodePacket(type, payload = {}) {
  return JSON.stringify({ t: type, p: payload });
}

export function decodePacket(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_PACKET_LENGTH) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.t !== 'string') return null;
    return {
      type: parsed.t,
      payload: parsed.p && typeof parsed.p === 'object' ? parsed.p : {},
    };
  } catch {
    return null;
  }
}
