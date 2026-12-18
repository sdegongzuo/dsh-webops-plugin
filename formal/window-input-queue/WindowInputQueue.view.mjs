const stageName = (current, human) => {
  if (current.stage === "idle") return human ? "人工占着前台" : "窗口空闲"
  if (current.stage === "preparing") return "已拿到票"
  if (current.stage === "dispatching") return "正在派发"
  if (current.stage === "finishing") return "派发已结束"
  if (current.stage === "blocked") return "窗口堵住"
  return "其他"
}

export const title = "一个窗口的输入权"

export const state = (vars) => stageName(vars.current, vars.human)

export const group = (vars) => {
  const name = stageName(vars.current, vars.human)
  if (name === "窗口堵住") return "堵住"
  if (name === "人工占着前台") return "人工"
  if (name === "窗口空闲") return "空闲"
  return "持有"
}

export const colors = {
  空闲: "blue",
  人工: "tan",
  持有: "teal",
  堵住: "orange",
}

export const step = (action) => {
  const labels = {
    Acquire: "申请输入权",
    TimeOut: "候补超时，没有派发",
    CancelQueued: "取消候补，没有派发",
    CancelCurrent: "取消当前票",
    Release: "释放输入权",
    Dispatch: "派发按下",
    Settle: "按下回包",
    Takeover: "人工接管",
    ResolveSettled: "旧输入结束并让出窗口",
    ResolveReconnect: "只说重连了",
    Hold: "人工占住前台",
    Unhold: "人工放开前台",
    Foreground: "前台空出后唤醒队首",
  }
  return labels[action] ?? action
}
