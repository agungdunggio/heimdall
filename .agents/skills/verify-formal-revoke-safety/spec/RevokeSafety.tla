---- MODULE RevokeSafety ----
EXTENDS Naturals, FiniteSets

CONSTANTS Messages, RateLimit

VARIABLES processed, botRevoked, deleted, struck, deleteCount, auditMode

vars == <<processed, botRevoked, deleted, struck, deleteCount, auditMode>>

Init ==
  /\ processed = {}
  /\ botRevoked = {}
  /\ deleted = {}
  /\ struck = {}
  /\ deleteCount = 0
  /\ auditMode \in BOOLEAN

ToggleAudit(flag) ==
  /\ auditMode' = flag
  /\ UNCHANGED <<processed, botRevoked, deleted, struck, deleteCount>>

HandleViolation(m, deleteSucceeds) ==
  /\ m \in Messages
  /\ m \notin processed
  /\ m \notin botRevoked
  /\ IF auditMode \/ deleteCount >= RateLimit
     THEN /\ processed' = processed \cup {m}
          /\ UNCHANGED <<botRevoked, deleted, struck, deleteCount>>
     ELSE IF deleteSucceeds
          THEN /\ processed' = processed \cup {m}
               /\ botRevoked' = botRevoked \cup {m}
               /\ deleted' = deleted \cup {m}
               /\ struck' = struck \cup {m}
               /\ deleteCount' = deleteCount + 1
          ELSE /\ processed' = processed \cup {m}
               /\ botRevoked' = botRevoked \cup {m}
               /\ UNCHANGED <<deleted, struck, deleteCount>>
  /\ UNCHANGED auditMode

Next ==
  \/ \E flag \in BOOLEAN : ToggleAudit(flag)
  \/ \E m \in Messages, ok \in BOOLEAN : HandleViolation(m, ok)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ processed \subseteq Messages
  /\ botRevoked \subseteq Messages
  /\ deleted \subseteq Messages
  /\ struck \subseteq Messages
  /\ deleteCount \in 0..RateLimit
  /\ auditMode \in BOOLEAN

RateLimitBound == deleteCount <= RateLimit

StrikeImpliesDeleted == struck \subseteq deleted

DeletedImpliesBotRevoked == deleted \subseteq botRevoked

====
