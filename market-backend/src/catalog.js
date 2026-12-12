export const ASSETS = Object.freeze([
  ...[
    ['AAPL', 'Apple'],
    ['MSFT', 'Microsoft'],
    ['NVDA', 'NVIDIA'],
    ['TSLA', 'Tesla'],
    ['AMZN', 'Amazon']
  ].map(([symbol, name]) => ({ symbol, name, category: 'stocks' })),
  { symbol: 'GOLD', name: 'Gold', category: 'commodities' },
  { symbol: 'SILVER', name: 'Silver', category: 'commodities' },
  { symbol: 'WTI', name: 'Crude Oil (WTI)', category: 'commodities', eiaSeries: 'PET.RWTC.D', unit: 'USD/barrel' },
  { symbol: 'NATGAS', name: 'Natural Gas (Henry Hub)', category: 'commodities', eiaSeries: 'NG.RNGWHHD.D', unit: 'USD/MMBtu' },
  ...[
    ['BTC', 'Bitcoin'],
    ['ETH', 'Ethereum'],
    ['SOL', 'Solana'],
    ['BNB', 'BNB'],
    ['XRP', 'XRP']
  ].map(([symbol, name]) => ({ symbol, name, category: 'crypto' }))
]);

export const CATEGORIES = Object.freeze(['stocks', 'commodities', 'crypto']);

export function unavailableQuote(asset, reason, message) {
  return {
    symbol: asset.symbol,
    name: asset.name,
    category: asset.category,
    price: null,
    currency: 'USD',
    timestamp: null,
    delayed: true,
    provider: null,
    unit: asset.unit || null,
    status: 'unavailable',
    reason,
    message
  };
}
