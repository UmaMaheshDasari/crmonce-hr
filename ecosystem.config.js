// PM2 Ecosystem Config — Hostinger VPS Production
// Usage:
//   pm2 start ecosystem.config.js
//   pm2 save
//   pm2 startup   ← run the output command to auto-start on reboot

module.exports = {
  apps: [
    {
      name: 'hr-backend',
      script: './backend/src/server.js',
      cwd: '/var/www/hr-system',
      // Single worker (was 2): socket.io real-time notifications (the bell) use an in-memory
      // per-process socket map with NO shared adapter, so a 2-worker cluster split HR/employee
      // sockets across workers and dropped ~half of notifyUser/broadcast events (and the
      // non-sticky handshake flapped). One worker keeps all sockets in one process → every
      // notification is delivered. Revisit (add @socket.io/cluster-adapter or Redis + websocket
      // transport + sticky) only if one worker is no longer enough.
      instances: 1,
      exec_mode: 'cluster',      // kept: the single worker still gets NODE_APP_INSTANCE='0' → scheduler runs
      watch: false,
      max_memory_restart: '500M',
      env: {
        NODE_ENV: 'production',
        PORT: 5000,
      },
      error_file: '/var/log/hr-system/backend-error.log',
      out_file:   '/var/log/hr-system/backend-out.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      merge_logs: true,
      autorestart: true,
      restart_delay: 3000,
    },
  ],
};
