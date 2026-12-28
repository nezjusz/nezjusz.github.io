const COLOURS = ['#ff8a70', '#ffd37a', '#f8edf0', '#ff7d9c'];
const calm = matchMedia('(prefers-reduced-motion: reduce)');
let frame = 0;

export function stopFireworks() {
  cancelAnimationFrame(frame);
  frame = 0;
}

export function startFireworks(canvas) {
  if (frame || calm.matches) return;
  const context = canvas.getContext('2d');
  let sparks = [], last = performance.now(), wait = 0;

  function burst() {
    const x = canvas.width * (.1 + Math.random() * .8), y = canvas.height * (.1 + Math.random() * .4);
    const colour = COLOURS[Math.floor(Math.random() * COLOURS.length)];
    const power = Math.min(canvas.width, canvas.height) * (.25 + Math.random() * .25);
    for (let i = 0; i < 70; i++) {
      const angle = Math.random() * Math.PI * 2, speed = power * Math.sqrt(Math.random());
      sparks.push({ x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, life: 1, colour });
    }
  }

  function draw(time) {
    const step = Math.min((time - last) / 1000, .05);
    last = time;
    if (canvas.width !== canvas.clientWidth || canvas.height !== canvas.clientHeight) {
      canvas.width = canvas.clientWidth;
      canvas.height = canvas.clientHeight;
    }
    context.clearRect(0, 0, canvas.width, canvas.height);
    if (calm.matches) return stopFireworks();
    if ((wait -= step) <= 0) { burst(); wait = .5 + Math.random() * .9; }
    sparks = sparks.filter(spark => (spark.life -= step / 1.8) > 0);
    for (const spark of sparks) {
      spark.vx *= 1 - 1.2 * step;
      spark.vy += (90 - 1.2 * spark.vy) * step;
      spark.x += spark.vx * step;
      spark.y += spark.vy * step;
      context.globalAlpha = spark.life;
      context.fillStyle = spark.colour;
      context.beginPath();
      context.arc(spark.x, spark.y, 2.2, 0, Math.PI * 2);
      context.fill();
    }
    frame = requestAnimationFrame(draw);
  }
  frame = requestAnimationFrame(draw);
}
