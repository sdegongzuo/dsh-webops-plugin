/** 网页执行跨 CDP 及工具回执的字符预算。 */
export const EXECUTE_EXPORT_MAX_CHARS = 10_000_000
export const EXECUTE_RESULT_INLINE_CHARS = 18_000
export const EXECUTE_RESULT_MAX_CHARS = 256_000
/** 数据之外预留日志、错误及引用路径元数据空间。 */
export const EXECUTE_ENVELOPE_MAX_CHARS = 280_000
export const EXECUTE_RESULT_PAGE_MIN_CHARS = 1
export const EXECUTE_RESULT_PAGE_MAX_CHARS = 12_000
/** `network_body` 返回完整 JSON 超过该字符数时默认仅回传摘要并缓存原文，避免撑爆上下文。 */
export const NETWORK_BODY_SUMMARY_CHARS = 8_000
