let cachedApp: any = null;

export default async function handler(req: any, res: any) {
  try {
    if (!cachedApp) {
      const mod = await import('../src/app.js');
      cachedApp = mod.default || mod.createApp();
    }
    return cachedApp(req, res);
  } catch (err: any) {
    console.error('SERVERLESS BOOT ERROR:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify(
          {
            error: 'BOOT_FAILED',
            message: err?.message || String(err),
            name: err?.name,
            stack: err?.stack || null,
          },
          null,
          2,
        ),
      );
    }
  }
}
