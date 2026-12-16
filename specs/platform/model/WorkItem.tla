---------------------------- MODULE WorkItem ----------------------------
\* State names match config/transitions.yaml. The gate diffs Next against that file.
\* INTENDED_DEADLOCK none
EXTENDS Naturals
CONSTANTS MaxRetries
VARIABLES st, retries, approved, deployed, okGate, okTest
vars == <<st, retries, approved, deployed, okGate, okTest>>

States == {"requested","spec-drafted","waiting-owner-yes","building","gate-checks","testing","waiting-deploy-yes","deployed","verified","escalated","cancelled"}

Init == /\ st = "requested" /\ retries = 0 /\ approved = FALSE /\ deployed = FALSE
        /\ okGate = FALSE /\ okTest = FALSE

Draft == st = "requested" /\ st' = "spec-drafted" /\ UNCHANGED <<retries, approved, deployed, okGate, okTest>>
Submit == st = "spec-drafted" /\ st' = "waiting-owner-yes" /\ UNCHANGED <<retries, approved, deployed, okGate, okTest>>
OwnerYes == st = "waiting-owner-yes" /\ st' = "building" /\ approved' = TRUE /\ UNCHANGED <<retries, deployed, okGate, okTest>>
OwnerNo == st = "waiting-owner-yes" /\ st' = "spec-drafted" /\ UNCHANGED <<retries, approved, deployed, okGate, okTest>>
OpenPR == st = "building" /\ st' = "gate-checks" /\ okGate' = FALSE /\ okTest' = FALSE /\ UNCHANGED <<retries, approved, deployed>>

GatePass == st = "gate-checks" /\ st' = "testing" /\ okGate' = TRUE /\ UNCHANGED <<retries, approved, deployed, okTest>>
GateFailRetry == st = "gate-checks" /\ retries < MaxRetries /\ st' = "building" /\ retries' = retries + 1 /\ UNCHANGED <<approved, deployed, okGate, okTest>>
GateFailOut == st = "gate-checks" /\ retries = MaxRetries /\ st' = "escalated" /\ UNCHANGED <<retries, approved, deployed, okGate, okTest>>

TestPass == st = "testing" /\ st' = "waiting-deploy-yes" /\ okTest' = TRUE /\ UNCHANGED <<retries, approved, deployed, okGate>>
TestFailRetry == st = "testing" /\ retries < MaxRetries /\ st' = "building" /\ retries' = retries + 1 /\ UNCHANGED <<approved, deployed, okGate, okTest>>
TestFailOut == st = "testing" /\ retries = MaxRetries /\ st' = "escalated" /\ UNCHANGED <<retries, approved, deployed, okGate, okTest>>

DeployYes == st = "waiting-deploy-yes" /\ st' = "deployed" /\ deployed' = TRUE /\ UNCHANGED <<retries, approved, okGate, okTest>>
DeployNo == st = "waiting-deploy-yes" /\ st' = "building" /\ UNCHANGED <<retries, approved, deployed, okGate, okTest>>
VerifyPass == st = "deployed" /\ st' = "verified" /\ UNCHANGED <<retries, approved, deployed, okGate, okTest>>
VerifyFail == st = "deployed" /\ st' = "escalated" /\ UNCHANGED <<retries, approved, deployed, okGate, okTest>>

ResumeEscalated == st = "escalated" /\ st' = "building" /\ retries' = 0 /\ UNCHANGED <<approved, deployed, okGate, okTest>>
CancelEscalated == st = "escalated" /\ st' = "cancelled" /\ UNCHANGED <<retries, approved, deployed, okGate, okTest>>
Cancel == st \in {"requested","spec-drafted","waiting-owner-yes","building","gate-checks","testing","waiting-deploy-yes"} /\ st' = "cancelled" /\ UNCHANGED <<retries, approved, deployed, okGate, okTest>>
End == st \in {"verified","cancelled"} /\ UNCHANGED vars

Next == Draft \/ Submit \/ OwnerYes \/ OwnerNo \/ OpenPR \/ GatePass \/ GateFailRetry \/ GateFailOut
     \/ TestPass \/ TestFailRetry \/ TestFailOut \/ DeployYes \/ DeployNo \/ VerifyPass \/ VerifyFail
     \/ ResumeEscalated \/ CancelEscalated \/ Cancel \/ End

TypeOK == /\ st \in States /\ retries \in 0..MaxRetries /\ approved \in BOOLEAN /\ deployed \in BOOLEAN
          /\ okGate \in BOOLEAN /\ okTest \in BOOLEAN
BuildNeedsApproval == st \in {"building","gate-checks","testing","waiting-deploy-yes","deployed","verified"} => approved
TestingNeedsGate == st \in {"testing","waiting-deploy-yes","deployed","verified"} => okGate
DeployWaitNeedsTest == st \in {"waiting-deploy-yes","deployed","verified"} => okTest
DeployedNeedsDeploy == st \in {"deployed","verified"} => deployed
RetriesBounded == retries <= MaxRetries
\* One variable holds the state, so a work item is in one state.
OneState == st \in States
\* Reaching deployed or verified is the model's ship step. It needs owner
\* approval, a gate pass, and a test pass. Nothing ships without them.
ShippedNeedsGateAndApproval == st \in {"deployed","verified"} => approved /\ okGate /\ okTest /\ deployed
=============================================================================
