module.exports = {
  apps: [
    {
      name: 'xyzw-local-runner',
      script: './index.js',
      cwd: __dirname,
      autorestart: true,
      watch: false,
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
        TZ: 'Asia/Shanghai',
      },
    },
  ],
};