export default {
  async fetch(
    request: Request,
    _env: Env,
    _ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    try {
      console.log(
        JSON.stringify({
          level: "info",
          message: "incoming request",
          method: request.method,
          path: url.pathname,
        }),
      );

      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({ ok: true });
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      console.error(
        JSON.stringify({
          level: "error",
          message: "unhandled fetch error",
          error: message,
          path: url.pathname,
        }),
      );
      return Response.json({ error: "Internal server error" }, { status: 500 });
    }
  },

  async scheduled(
    controller: ScheduledController,
    _env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    try {
      console.log(
        JSON.stringify({
          level: "info",
          message: "scheduled tick",
          cron: controller.cron,
          scheduledTime: controller.scheduledTime,
        }),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      console.error(
        JSON.stringify({
          level: "error",
          message: "unhandled scheduled error",
          error: message,
          cron: controller.cron,
        }),
      );
    }
  },
} satisfies ExportedHandler<Env>;
