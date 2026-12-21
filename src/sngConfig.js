// src/sngConfig.js — the Sit & Gos on offer. Must match SNGS_ROYAL / SNGS_GOLD
// in the frontend. Both modes reuse the same ids, so the buy-in tells them apart.
const SNGS = [
  { id: 'sng-micro', name: 'Micro Stakes', currency: 'royal', buyIn: 0.5,     max: 6 },
  { id: 'sng-low',   name: 'Low Stakes',   currency: 'royal', buyIn: 2,       max: 6 },
  { id: 'sng-mid',   name: 'High Stakes',  currency: 'royal', buyIn: 10,      max: 9 },
  { id: 'sng-micro', name: 'Micro Stakes', currency: 'gold',  buyIn: 100000,  max: 6 },
  { id: 'sng-low',   name: 'Low Stakes',   currency: 'gold',  buyIn: 400000,  max: 6 },
  { id: 'sng-mid',   name: 'High Stakes',  currency: 'gold',  buyIn: 1000000, max: 9 },
].map(s => ({ ...s, startingStack: 1000 }));

function getSngConfig(id, buyIn) {
  return SNGS.find(s => s.id === id && s.buyIn === Number(buyIn)) || null;
}

module.exports = { getSngConfig };
