import { move, type State, type TargetsFor, type WorkItem } from "../src/state-machine.ts";

type Expect<T extends true> = T;
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

export type TargetLocks = [
  Expect<Equal<TargetsFor<"requested">, "spec-drafted" | "cancelled">>,
  Expect<Equal<TargetsFor<"spec-drafted">, "waiting-owner-yes" | "cancelled">>,
  Expect<Equal<TargetsFor<"waiting-owner-yes">, "building" | "spec-drafted" | "cancelled">>,
  Expect<Equal<TargetsFor<"building">, "gate-checks" | "cancelled">>,
  Expect<Equal<TargetsFor<"gate-checks">, "testing" | "building" | "escalated" | "cancelled">>,
  Expect<Equal<TargetsFor<"testing">, "waiting-deploy-yes" | "building" | "escalated" | "cancelled">>,
  Expect<Equal<TargetsFor<"waiting-deploy-yes">, "deployed" | "building" | "cancelled">>,
  Expect<Equal<TargetsFor<"deployed">, "verified" | "escalated">>,
  Expect<Equal<TargetsFor<"verified">, never>>,
  Expect<Equal<TargetsFor<"escalated">, "building" | "cancelled">>,
  Expect<Equal<TargetsFor<"cancelled">, never>>,
];

function work<S extends State>(state: S): WorkItem & { readonly state: S } {
  return {
    identifier: "payments-test",
    team: "payments",
    state,
    retries: 0,
    stalled: false,
  };
}

void move(work("requested"), "spec-drafted");
void move(work("requested"), "cancelled");
void move(work("spec-drafted"), "waiting-owner-yes");
void move(work("waiting-owner-yes"), "building");
void move(work("waiting-owner-yes"), "spec-drafted");
void move(work("building"), "gate-checks");
void move(work("gate-checks"), "testing");
void move(work("testing"), "waiting-deploy-yes");
void move(work("waiting-deploy-yes"), "deployed");
void move(work("deployed"), "verified");
void move(work("escalated"), "building");

// @ts-expect-error requested cannot move to deployed
void move(work("requested"), "deployed");
// @ts-expect-error spec-drafted cannot skip the owner and start building
void move(work("spec-drafted"), "building");
// @ts-expect-error waiting-owner-yes cannot jump to verified
void move(work("waiting-owner-yes"), "verified");
// @ts-expect-error building cannot deploy
void move(work("building"), "deployed");
// @ts-expect-error gate-checks cannot deploy
void move(work("gate-checks"), "deployed");
// @ts-expect-error testing cannot verify production
void move(work("testing"), "verified");
// @ts-expect-error waiting-deploy-yes cannot return to requested
void move(work("waiting-deploy-yes"), "requested");
// @ts-expect-error deployed cannot return to building
void move(work("deployed"), "building");
// @ts-expect-error verified is a final state
void move(work("verified"), "cancelled");
// @ts-expect-error cancelled is a final state
void move(work("cancelled"), "requested");
// @ts-expect-error escalated cannot verify
void move(work("escalated"), "verified");
