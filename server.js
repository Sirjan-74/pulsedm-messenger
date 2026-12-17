const { createApp } = require('./src/app');

const PORT = parseInt(process.env.PORT || '3000', 10);

async function start() {
  const { server, db } = await createApp();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`PulseDM messenger running at http://0.0.0.0:${PORT} (storage: ${db.isPostgres ? 'postgres' : 'sqlite'})`);
  });
}

start().catch((err) => {
  console.error('Failed to start PulseDM:', err);
  process.exit(1);
});
