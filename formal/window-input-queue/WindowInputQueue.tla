---- MODULE WindowInputQueue ----
\* 一个窗口的输入权。动作对应 window-input-queue.cjs：
\* Acquire/startNext、排队超时与取消候补、cancel、release、noteDispatched、
\* noteSettled、bumpControlEpoch、resolveBlocked。
\* 窗口重建、端点销毁、带票窗口写、人工选择代次不在本模型里，
\* 由 scripts/check-window-input-queue.mjs 驱动真实类检查。
\*
\* current 始终是记录，避免 TLC 把记录和字符串拿来比较。
\* stage = "idle" 表示窗口没有当前票。

EXTENDS Integers, Sequences

CONSTANTS A, B, None
Requests == {A, B}
Idle == [req |-> None, stage |-> "idle"]

VARIABLES
  human,    \* humanForegroundAllows()
  cepoch,   \* controlEpoch，本模型最多增加一次
  current,  \* [req |-> 请求或 None, stage |-> 阶段]
  pending,  \* 候补，队首先拿到票
  inflight, \* 已发出、尚未回包的 Input 条数，模型里是 0 或 1
  pressed,  \* 还有没有未抬起的按下
  used,     \* 已经申请过，不能再申请
  sealed,   \* 正在 blocked 的请求；None 表示没有
  done      \* 已经结束，不能再成为当前票或候补

vars == <<human, cepoch, current, pending, inflight, pressed, used, sealed, done>>

Stages == {"preparing", "dispatching", "finishing", "blocked"}

Init ==
  /\ human = FALSE
  /\ cepoch = 0
  /\ current = Idle
  /\ pending = <<>>
  /\ inflight = 0
  /\ pressed = FALSE
  /\ used = {}
  /\ sealed = None
  /\ done = {}

\* 当前票让出窗口后，没有人工占前台才唤醒队首。对应 startNext。
Grant ==
  IF human \/ pending = <<>>
  THEN /\ current' = Idle
       /\ pending' = pending
       /\ inflight' = 0
       /\ pressed' = FALSE
       /\ sealed' = None
  ELSE /\ current' = [req |-> Head(pending), stage |-> "preparing"]
       /\ pending' = Tail(pending)
       /\ inflight' = 0
       /\ pressed' = FALSE
       /\ sealed' = None

Acquire(r) ==
  /\ r \notin used
  /\ used' = used \union {r}
  /\ done' = done
  /\ IF current.stage = "idle" /\ pending = <<>> /\ human = FALSE
     THEN /\ current' = [req |-> r, stage |-> "preparing"]
          /\ pending' = pending
          /\ inflight' = 0
          /\ pressed' = FALSE
          /\ sealed' = None
          /\ UNCHANGED <<human, cepoch>>
     ELSE /\ pending' = Append(pending, r)
          /\ UNCHANGED <<human, cepoch, current, inflight, pressed, sealed>>

LeavePending(r) ==
  /\ \E i \in 1..Len(pending) : pending[i] = r
  /\ pending' = SelectSeq(pending, LAMBDA item : item /= r)
  /\ done' = done \union {r}
  /\ UNCHANGED <<human, cepoch, current, inflight, pressed, used, sealed>>

TimeOut(r) == LeavePending(r)
CancelQueued(r) == LeavePending(r)

BlockCurrent ==
  /\ current' = [current EXCEPT !.stage = "blocked"]
  /\ sealed' = current.req
  /\ done' = done
  /\ UNCHANGED <<human, pending, inflight, pressed, used>>

CancelCurrent ==
  /\ current.stage /= "idle"
  /\ UNCHANGED cepoch
  /\ IF inflight > 0 \/ pressed
     THEN BlockCurrent
     ELSE /\ current.stage \in {"preparing", "finishing"}
          /\ done' = done \union {current.req}
          /\ Grant
          /\ UNCHANGED <<human, used>>

Release ==
  /\ current.stage /= "idle"
  /\ UNCHANGED cepoch
  /\ IF current.stage = "blocked" \/ inflight > 0 \/ pressed
     THEN BlockCurrent
     ELSE /\ done' = done \union {current.req}
          /\ Grant
          /\ UNCHANGED <<human, used>>

Dispatch ==
  /\ current.stage \in {"preparing", "dispatching", "finishing"}
  /\ inflight = 0
  /\ pressed = FALSE
  /\ current' = [current EXCEPT !.stage = "dispatching"]
  /\ inflight' = 1
  /\ pressed' = TRUE
  /\ UNCHANGED <<human, cepoch, pending, used, sealed, done>>

Settle ==
  /\ current.stage /= "idle"
  /\ inflight = 1
  /\ inflight' = 0
  /\ pressed' = FALSE
  /\ IF current.stage = "dispatching"
     THEN current' = [current EXCEPT !.stage = "finishing"]
     ELSE UNCHANGED current
  /\ UNCHANGED <<human, cepoch, pending, used, sealed, done>>

Takeover ==
  /\ cepoch < 1
  /\ cepoch' = cepoch + 1
  /\ IF current.stage = "idle"
     THEN UNCHANGED <<human, current, pending, inflight, pressed, used, sealed, done>>
     ELSE IF current.stage = "blocked" \/ inflight > 0 \/ pressed
          THEN BlockCurrent
          ELSE /\ done' = done \union {current.req}
               /\ Grant
               /\ UNCHANGED <<human, used>>

ResolveSettled ==
  /\ current.stage = "blocked"
  /\ inflight = 0
  /\ pressed = FALSE
  /\ done' = done \union {current.req}
  /\ Grant
  /\ UNCHANGED <<human, cepoch, used>>

\* 重连不改变任何变量。对应 resolveBlocked(..., "reconnected") 返回 false。
ResolveReconnect ==
  /\ current.stage = "blocked"
  /\ UNCHANGED vars

Hold ==
  /\ human = FALSE
  /\ human' = TRUE
  /\ UNCHANGED <<cepoch, current, pending, inflight, pressed, used, sealed, done>>

Unhold ==
  /\ human = TRUE
  /\ human' = FALSE
  /\ UNCHANGED <<cepoch, current, pending, inflight, pressed, used, sealed, done>>

Foreground ==
  IF current.stage /= "idle" \/ human \/ pending = <<>>
  THEN UNCHANGED vars
  ELSE /\ done' = done
       /\ Grant
       /\ UNCHANGED <<human, cepoch, used>>

Next ==
  \/ \E r \in Requests : Acquire(r)
  \/ \E r \in Requests : TimeOut(r)
  \/ \E r \in Requests : CancelQueued(r)
  \/ CancelCurrent
  \/ Release
  \/ Dispatch
  \/ Settle
  \/ Takeover
  \/ ResolveSettled
  \/ ResolveReconnect
  \/ Hold
  \/ Unhold
  \/ Foreground

Spec == Init /\ [][Next]_vars

\* 候补里的请求互不相同，并且不会同时是当前票。结束过的请求不会再出现。
QueueSound ==
  /\ \A i, j \in 1..Len(pending) : i /= j => pending[i] /= pending[j]
  /\ current.stage = "idle" \/ ~ \E i \in 1..Len(pending) : pending[i] = current.req
  /\ \A i \in 1..Len(pending) : pending[i] \in used /\ pending[i] \notin done
  /\ current.stage = "idle" \/ (current.req \in used /\ current.req \notin done /\ current.stage \in Stages)
  /\ inflight \in {0, 1}
  /\ inflight = 1 => current.stage /= "idle"
  /\ pressed => current.stage /= "idle" /\ inflight = 1

\* blocked 的请求一直占着窗口，直到按已结束的证据解开。重连不会把它清掉。
BlockedSealed ==
  IF sealed = None
  THEN current.stage /= "blocked"
  ELSE current.req = sealed /\ current.stage = "blocked"

====
