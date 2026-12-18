/** 网页写操作看不到自动电脑操作的最近一次写入。这不是锁。 */

export const CROSS_LAYER_WARNING =
  'cross_layer=unprotected. File dialogs, save prompts, certificates and permission prompts are not identified here. Computer-use writes are not checked, so simultaneous start is not prevented. Reads are unchanged.'

/** 写操作回执里的短标记；完整边界说明只在系统提示里声明一次，避免每轮重复。 */
export const CROSS_LAYER_RECEIPT_TAG = 'cross_layer=unprotected'
