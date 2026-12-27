const IDLE_MAX_S = Number(process.env.WORKER_IDLE_MAX_SECONDS ?? 3600);
console.log(JSON.stringify({ level: 'info', msg: 'worker ready' }));
