export function philippineDateTime(timestamp: number): string {
  return new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 16);
}

export function nextPhilippineMinute(timestamp: number): string {
  return philippineDateTime((Math.floor(timestamp / 60000) + 1) * 60000);
}
