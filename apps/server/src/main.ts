import "dotenv/config";
import "reflect-metadata";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { initServerFileLogger } from "./common/file-logger";

async function bootstrap(): Promise<void> {
  const logFile = initServerFileLogger();
  const { NestFactory, HttpAdapterHost } = await import("@nestjs/core");
  const { ValidationPipe, Logger } = await import("@nestjs/common");
  const { AppModule } = await import("./app.module");
  const { DatabaseExceptionFilter } = await import("./common/database-exception.filter");

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    cors: false,
    // A long markdown article is posted to /videogen/scripts as a whole. The
    // Express default 100kb limit would reject it long before the screenplay
    // sectioning runs. Raise the transport limit, not the content.
    bodyParser: false,
  });
  app.useBodyParser("json", { limit: "50mb" });
  app.useBodyParser("urlencoded", { limit: "50mb", extended: true });
  app.enableCors({
    origin: (process.env.OPENREEL_CORS ?? "http://localhost:5173").split(","),
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    credentials: true,
  });
  app.setGlobalPrefix("api", { exclude: [] });
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: false }));
  app.useGlobalFilters(new DatabaseExceptionFilter(app.get(HttpAdapterHost).httpAdapter));

  const port = Number(process.env.PORT ?? 4000);
  await app.listen(port);
  Logger.log(`OpenReel server listening on http://localhost:${port}/api`, "Bootstrap");
  Logger.log(`Server log file: ${logFile}`, "Bootstrap");
}

void bootstrap();
