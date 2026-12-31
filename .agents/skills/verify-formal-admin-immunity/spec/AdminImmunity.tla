---- MODULE AdminImmunity ----
EXTENDS Naturals

CONSTANTS Senders, BotSelf, Owner, Admins, Exempt

VARIABLES metaStatus, deleted, struck

vars == <<metaStatus, deleted, struck>>

Init ==
  /\ metaStatus \in {"ready", "unavailable"}
  /\ deleted = {}
  /\ struck = {}

ToggleMeta(s) ==
  /\ s \in {"ready", "unavailable"}
  /\ metaStatus' = s
  /\ UNCHANGED <<deleted, struck>>

Evaluate(sender, fromMe) ==
  LET isBotSelf == fromMe \/ sender = BotSelf
      isExempt  == sender \in Exempt
      isOwner   == metaStatus = "ready" /\ sender = Owner
      isAdmin   == metaStatus = "ready" /\ sender \in Admins
      canAct    == metaStatus = "ready" /\ ~isBotSelf /\ ~isExempt /\ ~isOwner /\ ~isAdmin
  IN /\ IF canAct
        THEN /\ deleted' = deleted \cup {sender}
             /\ struck' = struck \cup {sender}
        ELSE /\ UNCHANGED <<deleted, struck>>
     /\ UNCHANGED metaStatus

Next ==
  \/ \E s \in {"ready", "unavailable"} : ToggleMeta(s)
  \/ \E sender \in Senders, fromMe \in BOOLEAN : Evaluate(sender, fromMe)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ metaStatus \in {"ready", "unavailable"}
  /\ deleted \subseteq Senders
  /\ struck \subseteq Senders

ImmuneNeverDeleted ==
  /\ BotSelf \notin deleted
  /\ Owner \notin deleted
  /\ (Admins \cap deleted) = {}
  /\ (Exempt \cap deleted) = {}

ImmuneNeverStruck ==
  /\ BotSelf \notin struck
  /\ Owner \notin struck
  /\ (Admins \cap struck) = {}
  /\ (Exempt \cap struck) = {}

====
