import { runFile } from "./record";

runFile("a-keeps", Number(process.env.INFINITARY_SHARED_WORKER_KEEP));
