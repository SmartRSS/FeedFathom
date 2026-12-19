import { createServerApp, type ServerServices } from "../src/server-app.ts";

const services = { config: { production: true } } as ServerServices;

export const app = await createServerApp(services);
