/** 真实页面用例。steps 走通用驱动，special 走需要两份身份或落盘的流程。 */

const click = (name, expect, extra = {}) => ({ click: name, expect, ...extra })

export const cases = [
  // 定位 20
  { id: 'L01', module: 'locate', purpose: '普通按钮只点击一次', quick: true, steps: [{ open: '/buttons' }, click('普通按钮', { page: '按钮页', event: 'click', id: 'plain', count: 1 })] },
  { id: 'L02', module: 'locate', purpose: '两个同名按钮点中第二个', quick: true, steps: [{ open: '/buttons' }, click('保存', { page: '按钮页', event: 'click', id: 's2', count: 1 }, { nth: 1 })] },
  { id: 'L03', module: 'locate', purpose: '两个同名按钮点中第一个', steps: [{ open: '/buttons' }, click('保存', { page: '按钮页', event: 'click', id: 's1', count: 1 }, { nth: 0 })] },
  { id: 'L04', module: 'locate', purpose: '动态生成的按钮可以再点', steps: [{ open: '/buttons' }, click('生成', { page: '按钮页', event: 'generated', id: 'dyn', count: 1 }), click('新按钮', { page: '按钮页', event: 'click', id: 'dyn', count: 1 })] },
  { id: 'L05', module: 'locate', purpose: '重建后旧引用失效，新引用只点一次', special: 'staleRecreate' },
  { id: 'L06', module: 'locate', purpose: '重排后仍点中原来的按钮', steps: [{ open: '/buttons' }, click('交换顺序', { page: '按钮页', event: 'reordered', count: 1 }), click('前往甲', { page: '按钮页', event: 'click', id: 'go-a', count: 1 })] },
  { id: 'L07', module: 'locate', purpose: '隐藏后的按钮不能点中', steps: [{ open: '/buttons' }, click('隐藏目标', { page: '按钮页', event: 'hidden', count: 1 }), { click: '可隐藏按钮', reject: true, expect: { page: '按钮页', event: 'click', id: 'hidden-target', count: 0 } }] },
  { id: 'L08', module: 'locate', purpose: '被遮罩挡住的按钮不能点中', steps: [{ open: '/buttons' }, click('盖住页面', { page: '按钮页', event: 'covered', count: 1 }), { click: '被盖按钮', reject: true, expect: { page: '按钮页', event: 'click', id: 'under', count: 0 } }] },
  { id: 'L09', module: 'locate', purpose: '禁用按钮不能报点击成功', quick: true, steps: [{ open: '/buttons' }, { click: '禁用按钮', reject: true, expect: { page: '按钮页', event: 'click', id: 'dis', count: 0 } }] },
  { id: 'L10', module: 'locate', purpose: 'aria-disabled 不能报点击成功', quick: true, steps: [{ open: '/buttons' }, { click: '无障碍禁用', reject: true, expect: { page: '按钮页', event: 'click', id: 'aria', count: 0 } }] },
  { id: 'L11', module: 'locate', purpose: '开放 Shadow 里的按钮点中一次', quick: true, steps: [{ open: '/shadow' }, click('影子按钮', { page: '影子页', event: 'click', id: 'shadow', count: 1 })] },
  { id: 'L12', module: 'locate', purpose: '封闭 Shadow 不能点出点击', steps: [{ open: '/shadow' }, { click: '封闭影子', reject: true, expect: { page: '影子页', event: 'click', id: 'closed-shadow', count: 0 } }] },
  { id: 'L13', module: 'locate', purpose: '导航后旧引用不能打到新页面', steps: [{ open: '/buttons' }, { remember: '普通按钮' }, { nav: '/land', expectUrl: '/land' }, { clickRef: 'ref', reject: true, expect: { page: '落地页', event: 'click', count: 0 } }] },
  { id: 'L14', module: 'locate', purpose: '甲页引用不能用在乙页', steps: [{ open: '/buttons' }, { remember: '普通按钮' }, { open: '/recover' }, { clickRef: 'ref', reject: true, expect: { page: '恢复页', event: 'click', count: 0 } }] },
  { id: 'L21', module: 'locate', purpose: '甲页引用不能拿去填乙页', steps: [{ open: '/inputs' }, { remember: '甲框' }, { open: '/recover' }, { fillRef: 'ref', value: '串页', reject: true, expect: { page: '恢复页', event: 'input', count: 0 } }] },
  { id: 'L15', module: 'locate', purpose: 'role=button 的盒子点中一次', steps: [{ open: '/buttons' }, click('盒子按钮', { page: '按钮页', event: 'click', id: 'boxbtn', count: 1 })] },
  { id: 'L16', module: 'locate', purpose: '点标签按钮不会勾上旁边的复选框', steps: [{ open: '/buttons' }, click('标签按钮', { page: '按钮页', event: 'click', id: 'lab', count: 1 }), { onlyExpect: { page: '按钮页', event: 'change', id: 'side', count: 0 } }] },
  { id: 'L17', module: 'locate', purpose: 'pointer-events 关掉的按钮不能假成功', steps: [{ open: '/buttons' }, { click: '点不着', reject: true, expect: { page: '按钮页', event: 'click', id: 'pe', count: 0 } }] },
  { id: 'L18', module: 'locate', purpose: '零尺寸按钮不能假成功', steps: [{ open: '/buttons' }, { click: '零尺寸', reject: true, expect: { page: '按钮页', event: 'click', id: 'zero', count: 0 } }] },
  { id: 'L19', module: 'locate', purpose: '点掉的按钮不能再用旧引用', steps: [{ open: '/buttons' }, { remember: '点后移除' }, click('点后移除', { page: '按钮页', event: 'click', id: 'remove', count: 1 }), { clickRef: 'ref', reject: true, expect: { page: '按钮页', event: 'click', id: 'remove', count: 1 } }] },
  { id: 'L20', module: 'locate', purpose: '点第一个保存不会打到第二个', steps: [{ open: '/buttons' }, click('保存', { page: '按钮页', event: 'click', id: 's1', count: 1 }), { onlyExpect: { page: '按钮页', event: 'click', id: 's2', count: 0 } }] },

  // 输入 25
  { id: 'I01', module: 'input', purpose: '文本框写入指定内容', quick: true, steps: [{ open: '/inputs' }, { fill: '文本框', value: '你好', expect: { page: '输入页', event: 'input', id: 'text', value: '你好', count: 1 } }] },
  { id: 'I02', module: 'input', purpose: '多行框保留换行', steps: [{ open: '/inputs' }, { fill: '多行框', value: '甲\n乙', expect: { page: '输入页', event: 'input', id: 'area', value: '甲\n乙', count: 1 } }] },
  { id: 'I03', module: 'input', purpose: '可编辑区写入文本', steps: [{ open: '/inputs' }, { fill: '可编辑区', value: '编辑', expect: { page: '输入页', event: 'input', id: 'edit', value: '编辑', count: 1 } }] },
  { id: 'I04', module: 'input', purpose: '下拉框按 value 选中蓝', quick: true, steps: [{ open: '/inputs' }, { fill: '下拉框', value: 'blue', expect: { page: '输入页', event: 'change', id: 'sel', value: 'blue', count: 1 } }] },
  { id: 'I05', module: 'input', purpose: '下拉框按可见文字选中蓝', steps: [{ open: '/inputs' }, { fill: '下拉框', value: '蓝', expect: { page: '输入页', event: 'change', id: 'sel', value: 'blue', count: 1 } }] },
  { id: 'I06', module: 'input', purpose: '下拉框对不上时不能清空', quick: true, steps: [{ open: '/inputs' }, { fill: '下拉框', value: '不存在', reject: true, expect: { page: '输入页', event: 'change', id: 'sel', count: 0 } }] },
  { id: 'I07', module: 'input', purpose: '复选框点击一次', steps: [{ open: '/inputs' }, click('勾选', { page: '输入页', event: 'change', id: 'box', count: 1 })] },
  { id: 'I08', module: 'input', purpose: '复选框再点一次变成两次变更', steps: [{ open: '/inputs' }, click('勾选', { page: '输入页', event: 'change', id: 'box', count: 1 }), click('勾选', { page: '输入页', event: 'change', id: 'box', count: 2 })] },
  { id: 'I09', module: 'input', purpose: '单选点中蓝色', steps: [{ open: '/inputs' }, click('蓝色', { page: '输入页', event: 'change', id: 'rb', count: 1 })] },
  { id: 'I10', module: 'input', purpose: '数字框写入 42', steps: [{ open: '/inputs' }, { fill: '数字框', value: '42', expect: { page: '输入页', event: 'input', id: 'num', value: '42', count: 1 } }] },
  { id: 'I11', module: 'input', purpose: '已有内容被整段替换', steps: [{ open: '/inputs' }, { fill: '已有内容', value: '新内容', expect: { page: '输入页', event: 'input', id: 'preset', value: '新内容', count: 1 } }] },
  { id: 'I12', module: 'input', purpose: '中文写入文本框', steps: [{ open: '/inputs' }, { fill: '中文框', value: '中文', expect: { page: '输入页', event: 'input', id: 'zh', value: '中文', count: 1 } }] },
  { id: 'I13', module: 'input', purpose: '普通输入框允许清空', steps: [{ open: '/inputs' }, { fill: '可清空', value: '', allowEmpty: true, expect: { page: '输入页', event: 'input', id: 'clearme', value: '', count: 1 } }] },
  { id: 'I14', module: 'input', purpose: '回车提交表单一遍', steps: [{ open: '/inputs' }, { press: '检索', key: 'Enter', expect: { page: '输入页', event: 'submit', id: 'form', count: 1 } }] },
  { id: 'I15', module: 'input', purpose: 'Tab 把焦点移到下一个框', steps: [{ open: '/inputs' }, { press: '甲框', key: 'Tab' }, { onlyExpect: { page: '输入页', event: 'focus', id: 'b', count: 1 } }] },
  { id: 'I16', module: 'input', purpose: '受控框写入新值', steps: [{ open: '/inputs' }, { fill: '受控框', value: 'NEW', expect: { page: '输入页', event: 'input', id: 'controlled', value: 'NEW', count: 1 } }] },
  { id: 'I17', module: 'input', purpose: '点后消失的按钮只记一次', steps: [{ open: '/inputs' }, click('点后消失', { page: '输入页', event: 'click', id: 'vanish', count: 1 })] },
  { id: 'I18', module: 'input', purpose: '连续两次单击记两次点击', steps: [{ open: '/inputs' }, click('双击目标', { page: '输入页', event: 'click', id: 'dbl', count: 1 }), click('双击目标', { page: '输入页', event: 'click', id: 'dbl', count: 2 })] },
  { id: 'I19', module: 'input', purpose: '禁用输入框不能改值', steps: [{ open: '/inputs' }, { fill: '禁用输入', value: '改', reject: true, expect: { page: '输入页', event: 'input', id: 'disin', count: 0 } }] },
  { id: 'I20', module: 'input', purpose: '按钮不能当输入框填', steps: [{ open: '/buttons' }, { fill: '普通按钮', value: '改', reject: true, expect: { page: '按钮页', event: 'input', count: 0 } }] },
  { id: 'I21', module: 'input', purpose: '没有的输入框不能填成功', steps: [{ open: '/inputs' }, { fill: '不存在的框', value: '改', reject: true, expect: { page: '输入页', event: 'input', count: 0 } }] },
  { id: 'I22', module: 'input', purpose: '一次填写只产生一次输入事件', steps: [{ open: '/inputs' }, { fill: '文本框', value: '一次', expect: { page: '输入页', event: 'input', id: 'text', value: '一次', count: 1 } }] },
  { id: 'I23', module: 'input', purpose: '超过 maxlength 不能整段写入', special: 'maxlength' },
  { id: 'I24', module: 'input', purpose: '只读框不能改值', steps: [{ open: '/inputs' }, { fill: '只读框', value: '改', reject: true, expect: { page: '输入页', event: 'input', id: 'ro', count: 0 } }] },
  { id: 'I26', module: 'input', purpose: '禁用分组里的输入框不能改值', steps: [{ open: '/inputs' }, { fill: '分组禁用', value: '改', reject: true, expect: { page: '输入页', event: 'input', id: 'fs', count: 0 } }] },
  { id: 'I25', module: 'input', purpose: '密码框写入指定值', steps: [{ open: '/inputs' }, { fill: '密码框', value: '秘密', expect: { page: '输入页', event: 'input', id: 'pw', value: '秘密', count: 1 } }] },

  // 导航 20
  { id: 'N01', module: 'nav', purpose: '链接跳到落地页', quick: true, steps: [{ open: '/nav' }, { click: '普通跳转' }, { wait: { url: '/land', timeoutMs: 3000 } }, { outlineIncludes: '已经到达落地页' }] },
  { id: 'N02', module: 'nav', purpose: '站内路由改文案', steps: [{ open: '/nav' }, click('站内路由', { page: '导航页', event: 'spa', count: 1 }), { outlineIncludes: 'item' }] },
  { id: 'N03', module: 'nav', purpose: '等到延迟出现的文案', steps: [{ open: '/nav' }, { click: '延迟标记' }, { wait: { text: '延迟完成', timeoutMs: 2000 } }, { onlyExpect: { page: '导航页', event: 'delayed', count: 1 } }] },
  { id: 'N04', module: 'nav', purpose: '持续请求结束后等到安静', steps: [{ open: '/nav' }, { click: '持续请求' }, { wait: { until: 'stable', timeoutMs: 3000 } }, { onlyExpect: { page: '导航页', event: 'pinged', count: 1 } }] },
  { id: 'N05', module: 'nav', purpose: '业务失败原因出现在页面上', steps: [{ open: '/nav' }, { click: '业务失败' }, { wait: { text: 'biz-rejected', timeoutMs: 3000 } }] },
  { id: 'N06', module: 'nav', purpose: 'HTTP 500 出现在页面上', steps: [{ open: '/nav' }, { click: '请求失败' }, { wait: { text: '状态500', timeoutMs: 3000 } }] },
  { id: 'N07', module: 'nav', purpose: '慢请求在短等待内不算完成', fullOnly: true, steps: [{ open: '/nav' }, { click: '请求超时' }, { wait: { text: 'slow-done', timeoutMs: 400 }, waitFail: true }] },
  { id: 'N08', module: 'nav', purpose: '两次重定向后落到落地页', steps: [{ open: '/nav' }, { click: '多次重定向' }, { wait: { url: '/land', timeoutMs: 3000 } }] },
  { id: 'N09', module: 'nav', purpose: '后退回到导航页', steps: [{ open: '/nav' }, { nav: '/land', expectUrl: '/land' }, { history: 'back', expectUrl: '/nav' }] },
  { id: 'N10', module: 'nav', purpose: '前进再次进入落地页', steps: [{ open: '/nav' }, { nav: '/land', expectUrl: '/land' }, { history: 'back', expectUrl: '/nav' }, { history: 'forward', expectUrl: '/land' }] },
  { id: 'N11', module: 'nav', purpose: '滚到视口外后再点懒加载', steps: [{ open: '/nav' }, { scroll: 1800 }, click('懒加载', { page: '导航页', event: 'lazy', count: 1 }), { outlineIncludes: '懒加载完成' }] },
  { id: 'N12', module: 'nav', purpose: '再加一行后快照能看见', steps: [{ open: '/nav' }, click('再加一行', { page: '导航页', event: 'rows', count: 1 }), { outlineIncludes: '行2' }] },
  { id: 'N13', module: 'nav', purpose: '局部更新后的文本进入快照', steps: [{ open: '/nav' }, click('局部更新', { page: '导航页', event: 'partial', count: 1 }), { outlineIncludes: '已局部更新' }] },
  { id: 'N14', module: 'nav', purpose: '直接导航到落地页', steps: [{ open: '/nav' }, { nav: '/land', expectUrl: '/land' }, { outlineIncludes: '已经到达落地页' }] },
  { id: 'N15', module: 'nav', purpose: '首页链接进入按钮页', steps: [{ open: '/' }, { click: '去按钮页' }, { wait: { url: '/buttons', timeoutMs: 3000 } }, { outlineIncludes: '普通按钮' }] },
  { id: 'N16', module: 'nav', purpose: '慢请求最终完成', fullOnly: true, steps: [{ open: '/nav' }, { click: '请求超时' }, { wait: { text: 'slow-done', timeoutMs: 4000 } }] },
  { id: 'N17', module: 'nav', purpose: '目标隐藏后等待条件成立', steps: [{ open: '/nav' }, { remember: '将消失' }, { click: '藏起目标' }, { wait: { refKey: 'ref', refState: 'hidden', timeoutMs: 2000 } }] },
  { id: 'N18', module: 'nav', purpose: '按钮变可用后再点击', steps: [{ open: '/nav' }, { wait: { name: '稍后可用', refState: 'enabled', timeoutMs: 2000 } }, click('稍后可用', { page: '导航页', event: 'click', id: 'later', count: 1 })] },
  { id: 'N19', module: 'nav', purpose: '刷新后仍能点击', steps: [{ open: '/recover' }, click('恢复按钮', { page: '恢复页', event: 'click', id: 'ok', count: 1 }), { history: 'reload' }, click('恢复按钮', { page: '恢复页', event: 'click', id: 'ok', count: 2 })] },
  { id: 'N20', module: 'nav', purpose: '落地页按钮可点', steps: [{ open: '/land' }, click('落地按钮', { page: '落地页', event: 'click', id: 'landed-btn', count: 1 })] },

  // 弹窗 15
  { id: 'D01', module: 'dialog', purpose: '警告框接受后页面记下一笔', quick: true, steps: [{ open: '/dialogs' }, { click: '弹出警告', dialog: 'accept', expect: { page: '弹窗页', event: 'dialog', type: 'alert', count: 1 } }] },
  { id: 'D02', module: 'dialog', purpose: '确认框接受', steps: [{ open: '/dialogs' }, { click: '弹出确认', dialog: 'accept', expect: { page: '弹窗页', event: 'dialog', type: 'confirm', ok: true, count: 1 } }] },
  { id: 'D03', module: 'dialog', purpose: '确认框取消', steps: [{ open: '/dialogs' }, { click: '弹出确认', dialog: 'dismiss', expect: { page: '弹窗页', event: 'dialog', type: 'confirm', ok: false, count: 1 } }] },
  { id: 'D04', module: 'dialog', purpose: '提问框写入答案', steps: [{ open: '/dialogs' }, { click: '弹出提问', dialog: 'accept', promptText: '答案', expect: { page: '弹窗页', event: 'dialog', type: 'prompt', value: '答案', count: 1 } }] },
  { id: 'D16', module: 'dialog', purpose: '提问框取消', steps: [{ open: '/dialogs' }, { click: '弹出提问', dialog: 'dismiss', expect: { page: '弹窗页', event: 'dialog', type: 'prompt', count: 1 } }] },
  { id: 'D17', module: 'dialog', purpose: '提问框接受空字符串', steps: [{ open: '/dialogs' }, { click: '弹出提问', dialog: 'accept', promptText: '', allowEmpty: true, expect: { page: '弹窗页', event: 'dialog', type: 'prompt', value: '', count: 1 } }] },
  { id: 'D05', module: 'dialog', purpose: '遮罩按钮点中，底层不点中', quick: true, steps: [{ open: '/dialogs' }, { click: '打开遮罩' }, click('遮罩按钮', { page: '弹窗页', event: 'click', id: 'overlay-btn', count: 1 }), { onlyExpect: { page: '弹窗页', event: 'click', id: 'under2', count: 0 } }] },
  { id: 'D06', module: 'dialog', purpose: '嵌套浮层点中内层', steps: [{ open: '/dialogs' }, { click: '嵌套浮层' }, click('内层按钮', { page: '弹窗页', event: 'click', id: 'nest-btn', count: 1 })] },
  { id: 'D07', module: 'dialog', purpose: '页面关掉指针事件后不能点出弹框', steps: [{ open: '/dialogs' }, { click: '阻止操作' }, { click: '弹出警告', reject: true, expect: { page: '弹窗页', event: 'dialog', count: 0 } }] },
  { id: 'D08', module: 'dialog', purpose: 'window.open 增加持有标签', steps: [{ open: '/dialogs' }, { click: '打开新窗口' }, { sleep: 600 }, { expectHeld: 2 }] },
  { id: 'D09', module: 'dialog', purpose: '新标签链接增加持有标签', steps: [{ open: '/dialogs' }, { click: '新标签链接' }, { sleep: 600 }, { expectHeld: 2 }] },
  { id: 'D10', module: 'dialog', purpose: '连续两个警告都能接受', steps: [{ open: '/dialogs' }, { click: '弹出警告', dialog: 'accept' }, { click: '弹出警告', dialog: 'accept', expect: { page: '弹窗页', event: 'dialog', type: 'alert', count: 2 } }] },
  { id: 'D11', module: 'dialog', purpose: '遮罩还在时点不到底层', steps: [{ open: '/dialogs' }, { click: '打开遮罩' }, { click: '遮罩下按钮', reject: true, expect: { page: '弹窗页', event: 'click', id: 'under2', count: 0 } }] },
  { id: 'D12', module: 'dialog', purpose: '自定义浮层出现时页面有记录', steps: [{ open: '/dialogs' }, click('自定义浮层', { page: '弹窗页', event: 'custom', count: 1 })] },
  { id: 'D13', module: 'dialog', purpose: '打开遮罩后快照能看见遮罩按钮', steps: [{ open: '/dialogs' }, { click: '打开遮罩' }, { outlineIncludes: '遮罩按钮' }] },
  { id: 'D14', module: 'dialog', purpose: '三种弹框按钮都在快照里', steps: [{ open: '/dialogs' }, { outlineIncludes: '弹出警告' }, { outlineIncludes: '弹出确认' }, { outlineIncludes: '弹出提问' }] },
  { id: 'D15', module: 'dialog', purpose: '接受警告后页面还能打开遮罩', steps: [{ open: '/dialogs' }, { click: '弹出警告', dialog: 'accept' }, click('打开遮罩', { page: '弹窗页', event: 'overlay', count: 1 })] },

  // 并发 20
  { id: 'C01', module: 'concurrency', purpose: '两个身份各持有自己的页面', special: 'twoOwners' },
  { id: 'C02', module: 'concurrency', purpose: '别的身份不能点击', quick: true, special: 'otherOwner' },
  { id: 'C03', module: 'concurrency', purpose: '移交后只有新身份能点', special: 'handoff' },
  { id: 'C04', module: 'concurrency', purpose: '释放后可以重新领取', special: 'releaseClaim' },
  { id: 'C05', module: 'concurrency', purpose: '人工接管时拒绝写操作', special: 'humanHold' },
  { id: 'C06', module: 'concurrency', purpose: '后台标签仍能写入', special: 'backgroundFill' },
  { id: 'C07', module: 'concurrency', purpose: '两个标签的输入都落地', special: 'twoTabInputs' },
  { id: 'C08', module: 'concurrency', purpose: '一个标签失败不影响另一个', special: 'isolation' },
  { id: 'C09', module: 'concurrency', purpose: '取消等待后还能点击', special: 'cancelWait' },
  { id: 'C10', module: 'concurrency', purpose: '关闭完成后再点击被拒绝', quick: true, special: 'closeThenClick' },
  { id: 'C11', module: 'concurrency', purpose: '关闭进行中拒绝点击', special: 'slowClose' },
  { id: 'C12', module: 'concurrency', purpose: '家族移交过期每个标签只作废一次', fullOnly: true, special: 'familyOnce' },
  { id: 'C13', module: 'concurrency', purpose: '错误移交码不能领取', special: 'claimBad' },
  { id: 'C14', module: 'concurrency', purpose: '交出后不能再次移交', special: 'secondHandoff' },
  { id: 'C15', module: 'concurrency', purpose: '关掉一个标签，另一个仍能点', special: 'closeOneKeepOther' },
  { id: 'C16', module: 'concurrency', purpose: '别的身份不能看快照', special: 'foreignSnapshot' },
  { id: 'C17', module: 'concurrency', purpose: '释放后原身份不能点击', special: 'releaseThenClick' },
  { id: 'C18', module: 'concurrency', purpose: '同一身份持有三个标签', special: 'threeTabs' },
  { id: 'C19', module: 'concurrency', purpose: '激活前台不改后台内容', special: 'activateFront' },
  { id: 'C20', module: 'concurrency', purpose: '同一标签连续排队的两次点击都落地', special: 'queuedClicks' },

  // 文件 15
  { id: 'U01', module: 'files', purpose: '上传文件名进入控件', quick: true, special: 'uploadOne' },
  { id: 'U02', module: 'files', purpose: '不存在的文件不算设置成功', special: 'uploadMissing' },
  { id: 'U03', module: 'files', purpose: '多个文件都进入控件', special: 'uploadMulti' },
  { id: 'U04', module: 'files', purpose: '坏引用不设置文件', special: 'uploadWrongRef' },
  { id: 'U05', module: 'files', purpose: '空文件列表不发送设置', special: 'uploadEmpty' },
  { id: 'U06', module: 'files', purpose: '下载样例落到磁盘', fullOnly: true, special: 'downloadFile' },
  { id: 'U07', module: 'files', purpose: '第二份下载内容不同', fullOnly: true, special: 'downloadSecond' },
  { id: 'U08', module: 'files', purpose: '没有下载任务时原因是 missing', quick: true, special: 'statusMissing' },
  { id: 'U09', module: 'files', purpose: '未知下载任务不是归属错误', special: 'statusUnknown' },
  { id: 'U10', module: 'files', purpose: '文本链接可以保存', special: 'saveLink' },
  { id: 'U11', module: 'files', purpose: '视频站点拒绝且不派发', quick: true, special: 'videoReject' },
  { id: 'U12', module: 'files', purpose: '取消不存在的任务报 missing', special: 'cancelMissing' },
  { id: 'U13', module: 'files', purpose: '设置文件不产生点击', special: 'uploadNoClick' },
  { id: 'U14', module: 'files', purpose: '只登记下载时处于 listening', special: 'listenIdle' },
  { id: 'U15', module: 'files', purpose: 'reveal 未知任务报 missing', special: 'revealMissing' },

  // 恢复 15
  { id: 'R01', module: 'recover', purpose: '点错名字之后真按钮仍能点', quick: true, steps: [{ open: '/recover' }, { click: '不存在的按钮', reject: true, expect: { page: '恢复页', event: 'click', count: 0 } }, click('恢复按钮', { page: '恢复页', event: 'click', id: 'ok', count: 1 })] },
  { id: 'R02', module: 'recover', purpose: '三次坏引用后真按钮点中一次', special: 'badRefs' },
  { id: 'R03', module: 'recover', purpose: '等待超时后点击仍可用', special: 'waitTimeout' },
  { id: 'R04', module: 'recover', purpose: '离开页面后旧引用打不到新页面', steps: [{ open: '/buttons' }, { remember: '普通按钮' }, { nav: '/land' }, { clickRef: 'ref', reject: true, expect: { page: '落地页', event: 'click', count: 0 } }] },
  { id: 'R05', module: 'recover', purpose: '刷新后旧引用失效，新快照仍能点', steps: [{ open: '/recover' }, { remember: '恢复按钮' }, { history: 'reload' }, { clickRef: 'ref', reject: true }, click('恢复按钮', { page: '恢复页', event: 'click', id: 'ok', count: 1 })] },
  { id: 'R06', module: 'recover', purpose: '隐藏之后再点被拒绝', steps: [{ open: '/buttons' }, { click: '隐藏目标' }, { click: '可隐藏按钮', reject: true, expect: { page: '按钮页', event: 'click', id: 'hidden-target', count: 0 } }] },
  { id: 'R07', module: 'recover', purpose: '禁用按钮变可用后能点', steps: [{ open: '/nav' }, { wait: { name: '稍后可用', refState: 'enabled', timeoutMs: 2000 } }, click('稍后可用', { page: '导航页', event: 'click', id: 'later', count: 1 })] },
  { id: 'R08', module: 'recover', purpose: '遮罩上层可以点', steps: [{ open: '/dialogs' }, { click: '打开遮罩' }, click('遮罩按钮', { page: '弹窗页', event: 'click', id: 'overlay-btn', count: 1 })] },
  { id: 'R09', module: 'recover', purpose: '填错之后点击仍可用', steps: [{ open: '/inputs' }, { fill: '不存在的框', value: '改', reject: true }, click('点后消失', { page: '输入页', event: 'click', id: 'vanish', count: 1 })] },
  { id: 'R10', module: 'recover', purpose: '第二次点击是另一次事件', steps: [{ open: '/recover' }, click('恢复按钮', { page: '恢复页', event: 'click', id: 'ok', count: 1 }), click('恢复按钮', { page: '恢复页', event: 'click', id: 'ok', count: 2 })] },
  { id: 'R11', module: 'recover', purpose: '恢复页输入落地', steps: [{ open: '/recover' }, { fill: '恢复输入', value: '恢复', expect: { page: '恢复页', event: 'input', id: 'field', value: '恢复', count: 1 } }] },
  { id: 'R12', module: 'recover', purpose: '点另一个按钮不会打到恢复按钮', steps: [{ open: '/recover' }, click('另一个按钮', { page: '恢复页', event: 'click', id: 'other', count: 1 }), { onlyExpect: { page: '恢复页', event: 'click', id: 'ok', count: 0 } }] },
  { id: 'R13', module: 'recover', purpose: '导航离开后不再给旧页面加点击', steps: [{ open: '/buttons' }, click('普通按钮', { page: '按钮页', event: 'click', id: 'plain', count: 1 }), { nav: '/land' }, { onlyExpect: { page: '按钮页', event: 'click', id: 'plain', count: 1 } }] },
  { id: 'R14', module: 'recover', purpose: '元素移除后同名引用不再存在也可拒绝', steps: [{ open: '/buttons' }, click('点后移除', { page: '按钮页', event: 'click', id: 'remove', count: 1 }), { click: '点后移除', reject: true, expect: { page: '按钮页', event: 'click', id: 'remove', count: 1 } }] },
  { id: 'R15', module: 'recover', purpose: '点击后按钮仍留在快照里', steps: [{ open: '/recover' }, click('恢复按钮', { page: '恢复页', event: 'click', id: 'ok', count: 1 }), { outlineIncludes: '恢复按钮' }] },

  // 快照 20
  { id: 'S01', module: 'snapshot', purpose: '快照含有名字的按钮', quick: true, steps: [{ open: '/snap' }, { outlineIncludes: '有名字的按钮' }] },
  { id: 'S02', module: 'snapshot', purpose: '同名按钮出现在大纲里', steps: [{ open: '/snap' }, { outlineIncludes: '同名' }] },
  { id: 'S03', module: 'snapshot', purpose: '隐藏后大纲不再列出该按钮', steps: [{ open: '/buttons' }, { click: '隐藏目标' }, { outlineExcludes: '可隐藏按钮' }] },
  { id: 'S04', module: 'snapshot', purpose: '禁用状态写在大纲里', quick: true, steps: [{ open: '/buttons' }, { outlineIncludes: '禁用按钮' }, { outlineIncludes: 'disabled' }] },
  { id: 'S05', module: 'snapshot', purpose: '下拉框出现在大纲里', steps: [{ open: '/inputs' }, { outlineIncludes: '下拉框' }] },
  { id: 'S06', module: 'snapshot', purpose: '文本框出现在大纲里', steps: [{ open: '/inputs' }, { outlineIncludes: '文本框' }] },
  { id: 'S07', module: 'snapshot', purpose: '落地页正文在大纲里', steps: [{ open: '/land' }, { outlineIncludes: '已经到达落地页' }] },
  { id: 'S08', module: 'snapshot', purpose: '按钮页能看见普通按钮', steps: [{ open: '/buttons' }, { outlineIncludes: '普通按钮' }] },
  { id: 'S09', module: 'snapshot', purpose: '开放 Shadow 按钮在大纲里', steps: [{ open: '/shadow' }, { outlineIncludes: '影子按钮' }] },
  { id: 'S10', module: 'snapshot', purpose: '父页快照能看见框内按钮并只点中它', special: 'iframeBoundary' },
  { id: 'S11', module: 'snapshot', purpose: '局部更新后的文本在大纲里', steps: [{ open: '/nav' }, { click: '局部更新' }, { outlineIncludes: '已局部更新' }] },
  { id: 'S12', module: 'snapshot', purpose: '视口外按钮仍在大纲里', steps: [{ open: '/snap' }, { outlineIncludes: '视口外按钮' }] },
  { id: 'S13', module: 'snapshot', purpose: '新按钮生成后出现在大纲里', steps: [{ open: '/buttons' }, { click: '生成' }, { outlineIncludes: '新按钮' }] },
  { id: 'S14', module: 'snapshot', purpose: '重建后的按钮出现在大纲里', steps: [{ open: '/buttons' }, { click: '删除并重建' }, { outlineIncludes: '重生按钮' }] },
  { id: 'S15', module: 'snapshot', purpose: '链接出现在大纲里', steps: [{ open: '/snap' }, { outlineIncludes: '快照链接' }] },
  { id: 'S16', module: 'snapshot', purpose: '带名字的输入框出现在大纲里', steps: [{ open: '/snap' }, { outlineIncludes: '快照输入' }] },
  { id: 'S17', module: 'snapshot', purpose: '快照页的禁用按钮标了 disabled', steps: [{ open: '/snap' }, { outlineIncludes: '快照禁用' }, { outlineIncludes: 'disabled' }] },
  { id: 'S18', module: 'snapshot', purpose: '弹框按钮出现在大纲里', steps: [{ open: '/dialogs' }, { outlineIncludes: '弹出警告' }] },
  { id: 'S19', module: 'snapshot', purpose: '上传控件出现在大纲里', steps: [{ open: '/files' }, { outlineIncludes: '上传文件' }] },
  { id: 'S20', module: 'snapshot', purpose: '长文本仍能在大纲里看到开头', steps: [{ open: '/snap' }, { outlineIncludes: '段落' }] },

  // iframe 31
  { id: 'F01', module: 'iframe', purpose: '同源 iframe 内容出现在大纲里', quick: true, steps: [{ open: '/frame' }, { outlineIncludes: '框内按钮' }, { outlineIncludes: '内框' }] },
  { id: 'F02', module: 'iframe', purpose: 'srcdoc 按钮出现在大纲里', steps: [{ open: '/iframe/srcdoc' }, { outlineIncludes: '文档按钮' }] },
  { id: 'F03', module: 'iframe', purpose: '点击 iframe 内按钮一次', quick: true, steps: [{ open: '/frame' }, click('框内按钮', { page: '内框页', event: 'click', id: 'iframe-btn', count: 1 })] },
  { id: 'F04', module: 'iframe', purpose: '填写 iframe 内姓名', steps: [{ open: '/iframe/form' }, { fill: '姓名', value: '今不器', expect: { page: '表单内页', event: 'input', id: 'name', value: '今不器', count: 1 } }] },
  { id: 'F05', module: 'iframe', purpose: '选择 iframe 内下拉', steps: [{ open: '/iframe/controls' }, { fill: '框内下拉', value: 'dog', expect: { page: '禁用内页', event: 'change', id: 'sel', value: 'dog', count: 1 } }] },
  { id: 'F06', module: 'iframe', purpose: '提交 iframe 内表单并读到结果', quick: true, steps: [{ open: '/iframe/form' }, { fill: '姓名', value: '今不器' }, { fill: '邮箱', value: 'a@b.c' }, click('提交', { page: '表单内页', event: 'submit', id: 'form', value: '今不器/a@b.c', count: 1 }), { outlineIncludes: '已提交' }] },
  { id: 'F07', module: 'iframe', purpose: '只点指定 iframe 的保存', quick: true, steps: [{ open: '/iframe/saves' }, click('保存', { page: '甲框页', event: 'click', id: 'frame-a', count: 1 }, { nth: 1 }), { onlyExpect: { page: '乙框页', event: 'click', count: 0 } }, { onlyExpect: { page: '同名页', event: 'click', id: 'parent-save', count: 0 } }] },
  { id: 'F08', module: 'iframe', purpose: '两个 iframe 的同名保存互不命中', steps: [{ open: '/iframe/saves' }, click('保存', { page: '乙框页', event: 'click', id: 'frame-b', count: 1 }, { nth: 2 }), { onlyExpect: { page: '甲框页', event: 'click', count: 0 } }] },
  { id: 'F09', module: 'iframe', purpose: '两层嵌套 iframe 的按钮可见', steps: [{ open: '/iframe/nest' }, { outlineIncludes: '深层按钮' }, { outlineIncludes: '中层' }] },
  { id: 'F10', module: 'iframe', purpose: '点击两层嵌套 iframe 里的按钮', steps: [{ open: '/iframe/nest' }, click('深层按钮', { page: '深层页', event: 'click', id: 'deep', count: 1 })] },
  { id: 'F11', module: 'iframe', purpose: '主页面滚到下方后再点 iframe', steps: [{ open: '/iframe/below' }, click('页底按钮', { page: '页底内页', event: 'click', id: 'below', count: 1 })] },
  { id: 'F12', module: 'iframe', purpose: 'iframe 内部滚到底后再点', steps: [{ open: '/iframe/scroll' }, click('框底按钮', { page: '框底页', event: 'click', id: 'low', count: 1 })] },
  { id: 'F13', module: 'iframe', purpose: '主页面浮层挡住 iframe 时不点击', steps: [{ open: '/iframe/cover' }, click('盖住页面', { page: '遮挡页', event: 'covered', id: 'mask', count: 1 }), { click: '框内按钮', reject: true, expect: { page: '普通内页', event: 'click', id: 'plain', count: 0 } }] },
  { id: 'F14', module: 'iframe', purpose: 'iframe 内浮层挡住按钮时不点击', steps: [{ open: '/iframe/inner-cover' }, click('盖住框内', { page: '框内遮挡页', event: 'covered', id: 'inner-mask', count: 1 }), { click: '被盖按钮', reject: true, expect: { page: '框内遮挡页', event: 'click', id: 'under', count: 0 } }] },
  { id: 'F15', module: 'iframe', purpose: 'iframe 导航后旧引用失效', steps: [{ open: '/iframe/nav' }, { remember: '旧按钮' }, { click: '换文档' }, { clickRef: 'ref', reject: true, expect: { page: '旧文档页', event: 'click', id: 'old', count: 0 } }, { onlyExpect: { page: '新文档页', event: 'click', count: 0 } }, click('新按钮', { page: '新文档页', event: 'click', id: 'fresh', count: 1 })] },
  { id: 'F16', module: 'iframe', purpose: 'iframe 删除后旧引用失效', steps: [{ open: '/iframe/remove' }, { remember: '框内按钮' }, { click: '拆掉框' }, { clickRef: 'ref', reject: true, expect: { page: '普通内页', event: 'click', id: 'plain', count: 0 } }] },
  { id: 'F17', module: 'iframe', purpose: 'iframe 重建后旧引用不打到新按钮', steps: [{ open: '/iframe/recreate' }, { remember: '框内按钮' }, { click: '拆掉并重建' }, { clickRef: 'ref', reject: true, expect: { page: '普通内页', event: 'click', count: 0 } }, click('新按钮', { page: '新文档页', event: 'click', id: 'fresh', count: 1 })] },
  { id: 'F18', module: 'iframe', purpose: '动态插入的 iframe 可以再观察再点击', steps: [{ open: '/iframe/dynamic' }, { click: '插入框' }, { outlineIncludes: '框内按钮' }, click('框内按钮', { page: '普通内页', event: 'click', id: 'plain', count: 1 })] },
  { id: 'F19', module: 'iframe', purpose: '别的标签不能使用这个 iframe 的引用', steps: [{ open: '/iframe/saves' }, { remember: '保存', nth: 1 }, { open: '/buttons' }, { clickRef: 'ref', reject: true, expect: { page: '按钮页', event: 'click', count: 0 } }, { onlyExpect: { page: '甲框页', event: 'click', count: 0 } }] },
  { id: 'F20', module: 'iframe', purpose: 'iframe 内禁用按钮不能假成功', steps: [{ open: '/iframe/controls' }, { click: '禁用按钮', reject: true, expect: { page: '禁用内页', event: 'click', id: 'dis', count: 0 } }] },
  { id: 'F21', module: 'iframe', purpose: 'iframe 内只读框不能改值', steps: [{ open: '/iframe/controls' }, { fill: '只读框', value: '改', reject: true, expect: { page: '禁用内页', event: 'input', id: 'ro', count: 0 } }] },
  { id: 'F22', module: 'iframe', purpose: 'iframe 内超长填写被拒绝', steps: [{ open: '/iframe/controls' }, { fill: '限长框', value: '123456', reject: true, expect: { page: '禁用内页', event: 'input', id: 'max', count: 0 } }] },
  { id: 'F23', module: 'iframe', purpose: '跨端口 iframe 内容可见', steps: [{ open: '/iframe/cross' }, { outlineIncludes: '跨源正文' }, { outlineIncludes: '跨源按钮' }] },
  { id: 'F24', module: 'iframe', purpose: '跨端口 iframe 可以点击和填写', steps: [{ open: '/iframe/cross' }, click('跨源按钮', { page: '跨源内页', event: 'click', id: 'cross', count: 1 }), { fill: '跨源姓名', value: '跨源', expect: { page: '跨源内页', event: 'input', id: 'cross-name', value: '跨源', count: 1 } }] },
  { id: 'F25', module: 'iframe', purpose: '独立进程 iframe 可观察、点击和填写', steps: [{ open: '/iframe/oopif' }, { outlineIncludes: '独立按钮' }, click('独立按钮', { page: '独立进程内页', event: 'click', id: 'oopif', count: 1 }), { fill: '独立姓名', value: '独立', expect: { page: '独立进程内页', event: 'input', id: 'oopif-name', value: '独立', count: 1 } }, { onlyExpect: { page: '独立进程页', event: 'click', id: 'parent', count: 0 } }] },
  { id: 'F26', module: 'iframe', purpose: '打不开的 iframe 不拖垮父页', steps: [{ open: '/iframe/dead' }, { outlineIncludes: '父按钮' }, click('父按钮', { page: '失败页', event: 'click', id: 'parent', count: 1 })] },
  { id: 'F27', module: 'iframe', purpose: '多 iframe 超出预算的框不展开', steps: [{ open: '/iframe/many' }, { outlineIncludes: '甲01' }, { outlineExcludes: '甲10' }, { outlineIncludes: '未展开' }] },
  { id: 'F28', module: 'iframe', purpose: 'iframe 异步更新后重新观察再操作', special: 'iframeIncremental' },
  { id: 'F29', module: 'iframe', purpose: 'iframe 内开放 Shadow 按钮可点', steps: [{ open: '/iframe/shadow' }, click('影子保存', { page: '影子内页', event: 'click', id: 'shadow-frame', count: 1 })] },
  { id: 'F30', module: 'iframe', purpose: '关闭标签与 iframe 点击同时发生', special: 'iframeCloseRace' },
  { id: 'F31', module: 'iframe', purpose: '记录无框、单框、多框、嵌套和大量框的观察成本', special: 'iframePerf' },
  { id: 'F32', module: 'iframe', purpose: 'iframe 内 pushState 后旧引用失效', steps: [{ open: '/iframe/push' }, { remember: '留下' }, { click: '换地址', expect: { page: '换址内页', event: 'pushed', count: 1 } }, { clickRef: 'ref', reject: true, expect: { page: '换址内页', event: 'click', id: 'stay', count: 0 } }, click('留下', { page: '换址内页', event: 'click', id: 'stay', count: 1 })] },
]

const EXPECTED = { locate: 21, input: 26, nav: 20, dialog: 17, concurrency: 20, files: 15, recover: 15, snapshot: 20, iframe: 32 }

export function assertCatalog() {
  const ids = new Set()
  const counts = {}
  for (const item of cases) {
    if (ids.has(item.id)) throw new Error(`重复用例 ${item.id}`)
    ids.add(item.id)
    counts[item.module] = (counts[item.module] ?? 0) + 1
    if (item.steps === undefined && item.special === undefined) throw new Error(`${item.id} 没有步骤`)
  }
  if (cases.length !== 186) throw new Error(`用例 ${cases.length}，期望 186`)
  for (const [module, count] of Object.entries(EXPECTED)) {
    if (counts[module] !== count) throw new Error(`${module} ${counts[module] ?? 0}，期望 ${count}`)
  }
}

export function selectCases(suite) {
  assertCatalog()
  if (suite === 'full') return cases
  if (suite === 'quick') return cases.filter((item) => item.quick === true)
  if (suite === 'concurrency') return cases.filter((item) => item.module === 'concurrency')
  if (suite === 'standard') return cases.filter((item) => item.fullOnly !== true)
  throw new Error(`不认识的套件 ${suite}。可用 quick、standard、full、concurrency。`)
}
