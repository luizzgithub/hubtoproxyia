/**
 * PM2 Ecosystem Configuration
 * Orquestra a execução da API do ProxyHub
 *
 * Inicialização:
 *   npx pm2 start ecosystem.config.cjs
 *
 * Monitoramento:
 *   npx pm2 logs proxyhub
 *   npx pm2 monit
 */

module.exports = {
  apps: [
    {
      name: 'proxyhub',
      script: 'src/server.js',
      instances: 1,
      env: {
        NODE_ENV: 'production',
      },
      env_development: {
        NODE_ENV: 'development',
      },
      error_file: './logs/proxyhub-error.log',
      out_file: './logs/proxyhub-out.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      merge_logs: true,
      restart_delay: 5500,
      max_memory_restart: '500M',
      watch: false,
      ignore_watch: ['node_modules', 'logs', '.git'],
    }
  ],
};
