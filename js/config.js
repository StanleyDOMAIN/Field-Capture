// ---------------------------------------------------------------------------
// Field App settings. This file is public on GitHub Pages: only put PUBLIC keys
// here. NEVER the Supabase secret / service_role key.
// ---------------------------------------------------------------------------

// Supabase (publishable key is public by design; Row Level Security protects the data)
export const SUPABASE_URL = 'https://qrgwjnszazgtotubumiy.supabase.co';
export const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_yHL27UXUcF6JS2fEnkCSTg_UgOQLccu';

// Map background (OpenStreetMap standard tiles). Change here to switch provider.
export const MAP_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
export const MAP_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors';

// Address -> GPS lookup (Geoapify, free plan, commercial use allowed with attribution).
// Paste your Geoapify API key between the quotes. Leave it empty to turn lookups off
// (the map still works; pins can be placed by hand).
export const GEOAPIFY_KEY = '094b1e86bb3a40aeabcd580048021961';
