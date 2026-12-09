import { verifyGlibBackport } from './glib-backport.mjs';
await verifyGlibBackport();
console.log('Verified glib 0.18.5: exact upstream archive + RUSTSEC-2024-0429 two-line fix.');
