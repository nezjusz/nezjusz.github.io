export function timeLeft(now, end) {
  const seconds = Math.ceil((end - now) / 1000);
  return {
    day: Math.floor(seconds / 86400),
    hour: Math.floor(seconds / 3600) % 24,
    minute: Math.floor(seconds / 60) % 60,
    second: seconds % 60,
  };
}

// On 1 January this is the year that just began, otherwise the next one. Uses the visitor's own clock.
export function countdown(now) {
  const current = now.getFullYear();
  const party = now.getMonth() === 0 && now.getDate() === 1;
  const start = new Date(current, 0, 1), end = new Date(current + 1, 0, 1);
  return {
    party,
    current,
    year: party ? current : current + 1,
    passed: party ? 1 : (now - start) / (end - start),
    left: timeLeft(now, end),
  };
}
