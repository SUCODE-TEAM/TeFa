// Konfigurasi default URL Backend REST API PostgreSQL (Proxmox)
// - Biarkan kosong ('') agar otomatis memakai same-origin '/api' saat dibuka dari server Proxmox / Tunnel.
// - Untuk Vercel atau APK Android, isi dengan URL HTTPS publik backend Proxmox,
//   contoh: 'https://tefa-api.domainkamu.com/api' (atau atur lewat Settings di Dashboard Admin).
window.TEFA_API_BASE_URL = window.TEFA_API_BASE_URL || '';
