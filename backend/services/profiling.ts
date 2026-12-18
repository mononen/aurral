// Continuous wall-clock and heap profiles for Grafana Pyroscope, on only when PYROSCOPE_SERVER_ADDRESS is
// set. The SDK reads its other PYROSCOPE_* variables (flush interval, sampling, CPU time) itself. It loads the
// @datadog/pprof native addon, so a dynamic import keeps that addon out of processes (and desktop builds) that
// do not profile.
export async function startProfiling(processName: string) {
  if (!process.env.PYROSCOPE_SERVER_ADDRESS) return null;
  const { default: Pyroscope } = await import("@pyroscope/nodejs");
  Pyroscope.init({
    appName: process.env.PYROSCOPE_APPLICATION_NAME || "aurral",
    tags: {
      process: processName,
      ...(process.env.APP_VERSION !== undefined && { version: process.env.APP_VERSION }),
    },
  });
  Pyroscope.start();
  // Sends the profile collected since the last flush.
  return Pyroscope.stop;
}
