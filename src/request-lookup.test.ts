import { expect, test } from "bun:test";
import { requestLookup } from "./request-lookup";

test("the final check retries a pending miss that predates publication", async () => {
  const pending = Promise.withResolvers<string | undefined>();
  let published = false;
  let reads = 0;
  const lookup = requestLookup(() => {
    reads++;
    return reads === 1 ? pending.promise : Promise.resolve(published ? "ack" : undefined);
  }, error => { throw error; });

  expect(await lookup.poll(0)).toBeUndefined();
  const result = lookup.final(1_000);
  expect(reads).toBe(1);
  published = true;
  pending.resolve(undefined);

  expect(await result).toBe("ack");
  expect(reads).toBe(2);
});
