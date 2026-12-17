/** 网页写操作看不到自动电脑操作的最近一次写入。这不是锁。 */

export const CROSS_LAYER_WARNING =
  'cross_layer=unprotected. File dialogs, save prompts, certificates and permission prompts are not identified here. Computer-use writes are not checked, so simultaneous start is not prevented. Reads are unchanged.'
