// Field App settings. This file is public on GitHub Pages: only PUBLIC keys here.
// NEVER put the Supabase secret / service_role key in this file.

// Supabase (publishable key is public by design; Row Level Security protects the data)
export const SUPABASE_URL = 'https://qrgwjnszazgtotubumiy.supabase.co';
export const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_yHL27UXUcF6JS2fEnkCSTg_UgOQLccu';

// Map background (OpenStreetMap standard tiles)
export const MAP_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
export const MAP_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors';

// Address -> GPS lookup (Geoapify). Key restricted to https://stanleydomain.github.io
export const GEOAPIFY_KEY = '094b1e86bb3a40aeabcd580048021961';
