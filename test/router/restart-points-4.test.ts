// A quarter of the points at which a Router can be stopped in one full chain; see `points.ts`.
import { afterAll } from "vitest";
import { testPoints } from "./points.ts";
import { removeWorlds } from "./world.ts";

afterAll(removeWorlds);

await testPoints(4, 4);
