import { registerSW } from 'virtual:pwa-register';
import { devLog } from './lib/supabaseQueryHelper';

if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  try {
    registerSW({
      immediate: true,
      onOfflineReady() {
        devLog('[PWA] App ready for offline use');
      }
    });
  } catch (e) {
    console.warn('[PWA] Service worker registration warning:', e);
  }
}
