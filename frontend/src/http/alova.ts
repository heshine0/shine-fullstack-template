import AdapterUniapp from '@alova/adapter-uniapp'
import { createAlova } from 'alova'
import VueHook from 'alova/vue'
import { cookieJar } from './cookie-jar'
import { toLoginPage } from '@/utils/toLoginPage'

/** 后端统一成功响应结构：{ code:'OK', data, pagination? } */
export interface ApiEnvelope<T = any> {
  code: string
  message?: string
  data: T
  pagination?: {
    page: number
    pageSize: number
    total: number
    totalPages: number
  }
  issues?: unknown
}

/** method.config.meta 上的自定义标记 */
export interface RequestMeta {
  /**
   * 命中 Better Auth 原生端点（/api/auth/*）。
   * 这些端点成功时直接返回裸数据（如 user），不走 { code:'OK', data } 包装。
   */
  rawAuth?: boolean
  /** 出错时是否自动 toast（默认 true）。 */
  toast?: boolean
  /** 401 时是否跳过"清态并跳转登录页"（用于启动时静默探测会话）。 */
  skipAuthRedirect?: boolean
  [key: string]: unknown
}

// H5 端走 vite 同源代理（/api -> http://localhost:3000），相对路径以便浏览器自动携带会话 Cookie；
// 非 H5 端（小程序/App）无代理，直连后端基址并补上统一的 /api 前缀。
let baseURL = '/api'
// #ifndef H5
baseURL = `${import.meta.env.VITE_SERVER_BASEURL}/api`
// #endif

// 防止并发 401 时重复跳转登录页
let redirectingToLogin = false

/** 401：清除本地登录态并跳转登录页（Cookie 单通道，无 refresh token 概念）。 */
async function handleUnauthorized() {
  try {
    // 动态引入以打破 alova <-> store <-> api 之间的静态循环依赖
    const { useAuthStore } = await import('@/store/auth')
    useAuthStore().clear()
  }
  catch {
    // 忽略 store 尚未就绪的极端情况
  }
  if (!redirectingToLogin) {
    redirectingToLogin = true
    toLoginPage({ mode: 'reLaunch' })
    setTimeout(() => {
      redirectingToLogin = false
    }, 800)
  }
}

function pickMessage(raw: unknown): string {
  return (raw as ApiEnvelope | null | undefined)?.message || ''
}

// #ifndef H5
/**
 * 全局 hook uni.request / uni.uploadFile / uni.downloadFile：
 * 为每个请求 taskInstance 注入 onHeadersReceived 监听，捕获原始响应头并挂到
 * response._rawHeaders 上。adapter-uniapp 的 requestAdapter 闭包持有
 * taskInstance 但不向外暴露，因此这里在更底层 hook。
 *
 * 三路 Cookie 兜底链路：
 *   1. response.header['set-cookie'] —— 微信小程序会剥离，通常为空
 *   2. response.cookies              —— 基础库 2.10.0+，真机旧版可能拿不到
 *   3. response._rawHeaders          —— onHeadersReceived 捕获，最可靠
 */
function installRawHeadersHook() {
  const patchFn = <T extends (...args: any[]) => any>(
    name: 'request' | 'uploadFile' | 'downloadFile',
  ) => {
    const original = (uni as any)?.[name]
    if (typeof original !== 'function') {
      return
    }

    ;(uni as any)[name] = function (options: any) {
      const rawHeadersHolder: { value: any } = { value: null }

      // 包装 success 回调：把捕获到的原始响应头挂到 response 上
      const originalSuccess = options.success
      const wrappedOptions = {
        ...options,
        success: (res: any) => {
          if (rawHeadersHolder.value != null)
            res._rawHeaders = rawHeadersHolder.value
          originalSuccess?.(res)
        },
      }

      const task = original.call(uni, wrappedOptions)

      // hook onHeadersReceived（基础库 1.9.6+；H5 端 uni.request 返回 Promise 没有这个方法）
      if (task && typeof task.onHeadersReceived === 'function') {
        task.onHeadersReceived((headers: any) => {
          rawHeadersHolder.value = headers
        })
      }

      return task
    }
  }

  patchFn('request')
  patchFn('uploadFile')
  patchFn('downloadFile')
}
installRawHeadersHook()
// #endif

/**
 * alova 请求实例（Cookie 会话模式）。
 * - beforeRequest 不注入 Authorization，会话完全由 HttpOnly Cookie 承载；
 * - responded 解析后端统一结构，code !== 'OK' 抛错，HTTP 401 清态跳登录。
 * - 非 H5 端三路 Cookie 兜底：header.set-cookie + res.cookies + onHeadersReceived 原始头。
 */
const alovaInstance = createAlova({
  baseURL,
  ...AdapterUniapp(),
  timeout: 15000,
  statesHook: VueHook,

  beforeRequest(method) {
    // upload 走 multipart/form-data，Content-Type 需由 uni.uploadFile/浏览器自带 boundary，
    // 这里不能指定 application/json，否则服务端无法解析表单
    const isUpload = method.config.requestType === 'upload'
    method.config.headers = {
      ...(isUpload ? {} : { 'Content-Type': 'application/json' }),
      Accept: 'application/json, text/plain, */*',
      ...method.config.headers,
    }
    // #ifndef H5
    // 小程序/App：从本地 cookie 罐恢复会话（H5 由浏览器自动携带）
    const cookieHeader = cookieJar.getCookieHeader()
    if (cookieHeader) {
      method.config.headers.Cookie = cookieHeader
    }
    // #endif
  },

  responded: {
    onSuccess(response: any, method: any) {
      const { config } = method
      const meta = (config.meta ?? {}) as RequestMeta

      // #ifndef H5
      // 小程序/App：落盘 Set-Cookie（登录下发、会话轮换都依赖此步）
      // 三路兜底：header.set-cookie + res.cookies + onHeadersReceived 原始头
      cookieJar.saveFromResponse(
        response?.header,
        response?.cookies as string[] | undefined,
        (response as any)?._rawHeaders,
      )
      // #endif

      // 上传/下载请求原样返回，交由调用方处理
      if (config.requestType === 'upload' || config.requestType === 'download') {
        return response
      }

      const statusCode = response?.statusCode as number
      const rawData = response?.data

      // 401：未登录 / 会话失效
      if (statusCode === 401) {
        const silent = meta.skipAuthRedirect === true
        if (!silent) {
          void handleUnauthorized()
        }
        const message = pickMessage(rawData) || '登录已过期，请重新登录'
        if (!silent && meta.toast !== false) {
          uni.showToast({ title: message, icon: 'none' })
        }
        const error: any = new Error(message)
        error.statusCode = 401
        error.code = (rawData as ApiEnvelope | null)?.code
        throw error
      }

      // 其余非 2xx：按后端统一错误负载 { code, message, issues? } 提示
      if (statusCode < 200 || statusCode >= 300) {
        const message = pickMessage(rawData) || `请求失败[${statusCode}]`
        if (meta.toast !== false) {
          uni.showToast({ title: message, icon: 'none' })
        }
        const error: any = new Error(message)
        error.statusCode = statusCode
        error.code = (rawData as ApiEnvelope | null)?.code
        throw error
      }

      // Better Auth 原生端点：成功返回裸数据（sign-in 返回 user、sign-out 返回空对象）
      if (meta.rawAuth) {
        return rawData
      }

      // 统一包装：成功返回 data，业务码非 OK 抛错
      const body = rawData as ApiEnvelope
      if (body && body.code === 'OK') {
        return body.data
      }
      const message = body?.message || '请求失败'
      if (meta.toast !== false) {
        uni.showToast({ title: message, icon: 'none' })
      }
      const error: any = new Error(message)
      error.code = body?.code
      throw error
    },

    onError(err: unknown) {
      // 网络层错误（断网、超时、跨域等）给出统一提示后继续抛出
      const message = err instanceof Error ? err.message : '网络异常，请稍后再试'
      uni.showToast({ title: message, icon: 'none' })
      throw err
    },
  },
})

export const http = alovaInstance
