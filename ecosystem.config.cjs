module.exports = {
  apps: [
    {
      name: 'jms-api',
      cwd: __dirname,
      script: '.venv/bin/uvicorn',
      args: 'app.main:app --host 127.0.0.1 --port 8000 --workers 1',
      interpreter: 'none',
      autorestart: true,
      max_memory_restart: '1500M',
      env: {
        PYTHONUNBUFFERED: '1',
      },
    },
    {
      name: 'jms-auth',
      cwd: `${__dirname}/dashboard`,
      script: 'npm',
      args: 'run server',
      autorestart: true,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
        PORT: '5000',
      },
    },
  ],
};
