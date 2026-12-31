const path = require('path');

module.exports = {
  apps: [
    {
      name: 'autoviewer',
      script: path.join(__dirname, 'autoviewer.js'),
      cwd: __dirname,
      node_args: '--max-old-space-size=300',
      max_memory_restart: '450M',
      kill_timeout: 12000,
      env: {
        PORT: '3000',
        NODE_ENV: 'production',
        DOTENV_QUIET: 'true',
      },
    },
  ],
};
