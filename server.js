const { createApp } = require('./src/app');

const PORT = parseInt(process.env.PORT || '3000', 10);
const { server } = createApp();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`PulseDM messenger running at http://0.0.0.0:${PORT}`);
});

