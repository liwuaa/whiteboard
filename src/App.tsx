import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite'
import mime from 'mime/lite'
import { useLayoutEffect, useMemo, useState } from 'react'
import {
	type TldrawProps,
	type TLAsset,
	type TLAssetStore,
	DEFAULT_SUPPORTED_MEDIA_TYPE_LIST,
	createTLStore,
	LoadingScreen,
	ErrorScreen,
	DefaultSpinner,
	getSnapshot,
	loadSnapshot,
	react,
	Tldraw,
	type TLComponents,
} from 'tldraw'
import { DefaultMinimap } from './minimap/DefaultMinimap'
import { setMinimapRenderPaused } from './minimap/MinimapManager'
import { installPasteOffset } from './pasteOffset'
import 'tldraw/tldraw.css'

/**
 * 资源存储在 utools 附件中，快照里只保存一个很短的引用地址，
 * 不再把图片转成 base64 写进快照。
 * 注意：tldraw 4.2.0 的 asset.props.src 只接受 http: / https: / data: / asset: 协议，
 * 所以引用地址使用 asset: 协议。
 */
const ASSET_SRC_PREFIX = 'asset:utools/'

// asset.id -> objectURL 缓存，避免重复 resolve 时不断创建新的 ObjectURL。
// 注意：不回收 ObjectURL。tldraw 删除图片时资源记录仍保留在 store（及撤销历史）中，
// 而图片组件会缓存已解析的 URL，回收后撤销删除可能导致图片无法显示。
// ObjectURL 的生命周期与页面一致，页面卸载时由浏览器统一释放。
const objectUrlCache = new Map<string, string>()

// utools.onPluginOut 没有注销接口，且 React StrictMode 下 effect 会执行两次，
// 因此只注册一次，由当前挂载的 effect 更新实际执行的保存函数。
let pluginOutFlush: (() => void) | null = null
let pluginOutRegistered = false
function registerPluginOutOnce() {
	if (pluginOutRegistered || !window.utools) return
	pluginOutRegistered = true
	window.utools.onPluginOut(() => pluginOutFlush?.())
}

function getAssetMimeType(asset: TLAsset, fallback?: string | null) {
	const props = asset.props as { mimeType?: string | null }
	return props.mimeType || fallback || 'application/octet-stream'
}

const assetStore: TLAssetStore = {
	upload: async (asset, file) => {
		const isAssetUploaded = await window.utools.db.promises.getAttachment(
			asset.id,
		)

		if (!isAssetUploaded) {
			const attachment = new Uint8Array(await file.arrayBuffer())

			await window.utools.db.promises.postAttachment(
				asset.id,
				attachment,
				file.type,
			)
		}

		return {
			src: ASSET_SRC_PREFIX + encodeURIComponent(asset.id),
		}
	},
	resolve: async (asset) => {
		const cached = objectUrlCache.get(asset.id)
		if (cached) {
			return cached
		}

		let attachment: Uint8Array | null = null
		try {
			attachment = await window.utools.db.promises.getAttachment(asset.id)
		} catch {
			attachment = null
		}

		if (attachment) {
			let type: string | null = null
			try {
				type = await window.utools.db.promises.getAttachmentType(asset.id)
			} catch {
				type = null
			}

			const blob = new Blob([new Uint8Array(attachment)], {
				type: getAssetMimeType(asset, type),
			})
			const url = URL.createObjectURL(blob)
			objectUrlCache.set(asset.id, url)

			return url
		}

		// 兼容旧数据：早期版本把图片以 base64 data URL 存在 props.src 中，
		// 也可能是外部链接
		const src = (asset.props as { src?: string | null }).src
		if (src && !src.startsWith(ASSET_SRC_PREFIX)) {
			return src
		}

		return null
	},
}

const assetUrls = getAssetUrlsByImport((assetUrl) => assetUrl)

const PERSISTENCE_KEY = 'whiteboard-app'
const SAVE_DEBOUNCE_MS = 800

type LoadingState =
	| { status: 'loading' }
	| { status: 'ready' }
	| { status: 'error'; error: string }

type PersistedSnapshot = Parameters<typeof loadSnapshot>[1]

/**
 * 解析已保存的数据：
 * - 旧格式：值为 JSON 字符串（文件中被二次转义）
 * - 新格式：值直接是快照对象
 */
function parsePersistedSnapshot(raw: unknown): PersistedSnapshot | null {
	let value = raw
	// 最多解析两次，兼容字符串被再次字符串化的情况
	for (let i = 0; i < 2 && typeof value === 'string'; i++) {
		if (!value) return null
		value = JSON.parse(value)
	}
	if (value && typeof value === 'object') {
		return value as PersistedSnapshot
	}
	return null
}

// Migrate data from utools.dbStorage to localConfig
if (window.utools) {
	try {
		const data = window.utools.dbStorage.getItem(PERSISTENCE_KEY)

		// 确保数据有效且目标位置为空
		if (data && !window.preload.localConfig.getItem(PERSISTENCE_KEY)) {
			// 先确保新数据能够写入成功
			// 迁移必须同步落盘：setItem 现在是异步合并写入，若在落盘前删除旧数据，
			// 一旦进程提前退出就会丢失数据
			const localConfig = window.preload.localConfig
			const migrated =
				typeof localConfig.setItemSync === 'function'
					? localConfig.setItemSync(PERSISTENCE_KEY, data)
					: localConfig.setItem(PERSISTENCE_KEY, data)
			if (!migrated) {
				throw new Error('写入本地配置失败')
			}

			// 写入成功后再删除旧数据
			window.utools.dbStorage.removeItem(PERSISTENCE_KEY)
		}
	} catch (error) {
		alert(`数据迁移失败：${error}`)
		window.utools.showMainWindow()
	}
}

// 使用可暂停重绘的缩略图替换默认缩略图（其余交互、样式与官方实现一致）
const tldrawComponents: TLComponents = {
	Minimap: DefaultMinimap,
}

// 相机移动时加在 .tl-container 上的标记类，用于拖动期间的降级样式
const CAMERA_MOVING_CLASS = 'wb-camera-moving'

const App = () => {
	const [store] = useState(() =>
		createTLStore({ assets: window.utools ? assetStore : undefined }),
	)

	const [loadingState, setLoadingState] = useState<LoadingState>({
		status: 'loading',
	})

	// 保持 overrides 引用稳定，避免重复创建
	const overrides = useMemo<TldrawProps['overrides']>(
		() => ({
			actions: (editor, actions, helper) => {
				helper.insertMedia = async () => {
					const _files = await window.preload.openFiles({
						filters: [
							{
								name: '媒体',
								extensions: DEFAULT_SUPPORTED_MEDIA_TYPE_LIST.split(
									',',
								).flatMap((type) => {
									const extensions = mime.getAllExtensions(type)

									return extensions ? Array.from(extensions) : []
								}),
							},
						],
					})

					if (_files.some((file) => file.size >= 10 * 1024 * 1024)) {
						helper.addToast({
							severity: 'warning',
							title: '文件过大',
							description: '单个文件大小不能超过 10MB。',
						})
					}

					const files = _files
						.filter((file) => file.size < 10 * 1024 * 1024)
						.map(
							(file) =>
								new File([file], file.name, {
									type: mime.getType(file.name) || file.type,
								}),
						)

					if (files.length === 0) {
						return
					}

					editor.markHistoryStoppingPoint('insert media')
					await editor.putExternalContent({
						type: 'files',
						files,
						point: editor.getViewportPageBounds().center,
						ignoreParent: false,
					})
				}

				return actions
			},
		}),
		[],
	)

	// 监听相机状态：移动期间给容器加上标记类（触发降级样式）并暂停缩略图重绘，
	// 停止移动后（tldraw 默认在最后一次相机变化约 64ms 后判定为 idle）立即恢复。
	const handleMount = useMemo<NonNullable<TldrawProps['onMount']>>(
		() => (editor) => {
			const container = editor.getContainer()
			// 键盘粘贴落回原位置时加一点偏移，避免与原内容完全重叠
			const uninstallPasteOffset = installPasteOffset(editor)
			const stop = react('whiteboard camera moving', () => {
				const isMoving = editor.getCameraState() === 'moving'
				container.classList.toggle(CAMERA_MOVING_CLASS, isMoving)
				setMinimapRenderPaused(isMoving)
			})
			return () => {
				stop()
				container.classList.remove(CAMERA_MOVING_CLASS)
				// 卸载时恢复缩略图重绘，避免全局暂停标记残留
				setMinimapRenderPaused(false)
				uninstallPasteOffset()
			}
		},
		[],
	)

	useLayoutEffect(() => {
		setLoadingState({ status: 'loading' })

		// Get persisted data from local storage
		const persistedSnapshot: unknown = window.utools
			? window.preload.localConfig.getItem(PERSISTENCE_KEY)
			: localStorage.getItem(PERSISTENCE_KEY)

		if (persistedSnapshot) {
			try {
				const snapshot = parsePersistedSnapshot(persistedSnapshot)
				if (snapshot) {
					loadSnapshot(store, snapshot)
				}
				setLoadingState({ status: 'ready' })
			} catch (error: any) {
				setLoadingState({ status: 'error', error: error.message }) // Something went wrong
			}
		} else {
			setLoadingState({ status: 'ready' }) // Nothing persisted, continue with the empty store
		}

		// ---- 持久化 ----
		// 文档自上次保存后是否有修改
		let documentDirty = false
		// 会话状态（相机位置、当前页面等）自上次保存后是否有修改
		let sessionDirty = false
		let saveTimer: ReturnType<typeof setTimeout> | undefined

		const cancelScheduledSave = () => {
			if (saveTimer !== undefined) {
				clearTimeout(saveTimer)
				saveTimer = undefined
			}
		}

		const writeSnapshot = (sync: boolean) => {
			const snapshot = getSnapshot(store)

			if (window.utools) {
				const localConfig = window.preload.localConfig
				if (sync && typeof localConfig.setItemSync === 'function') {
					localConfig.setItemSync(PERSISTENCE_KEY, snapshot)
				} else {
					// 值为对象，直接存入配置 JSON，避免二次 JSON.stringify
					localConfig.setItem(PERSISTENCE_KEY, snapshot)
					if (sync && typeof localConfig.flushSync === 'function') {
						localConfig.flushSync()
					}
				}
			} else {
				localStorage.setItem(PERSISTENCE_KEY, JSON.stringify(snapshot))
			}

			documentDirty = false
			sessionDirty = false
		}

		// 文档修改后防抖保存（异步写入）
		const scheduleSave = () => {
			documentDirty = true
			cancelScheduledSave()
			saveTimer = setTimeout(() => {
				saveTimer = undefined
				try {
					writeSnapshot(false)
				} catch (error) {
					console.error('保存白板失败', error)
				}
			}, SAVE_DEBOUNCE_MS)
		}

		// 退出/隐藏时保存文档和当前会话（相机位置等）
		const flush = (sync: boolean) => {
			cancelScheduledSave()
			if (!documentDirty && !sessionDirty) {
				return
			}
			try {
				writeSnapshot(sync)
			} catch (error) {
				console.error('保存白板失败', error)
			}
		}

		// 只监听用户对文档的修改：拖动、缩放、鼠标移动只改变会话状态，不会触发保存
		const cleanupDocumentListener = store.listen(scheduleSave, {
			source: 'user',
			scope: 'document',
		})

		// 会话变化只做标记，不写盘
		const cleanupSessionListener = store.listen(
			() => {
				sessionDirty = true
			},
			{ scope: 'session' },
		)

		const onVisibilityChange = () => {
			if (document.visibilityState === 'hidden') {
				flush(true)
			}
		}
		const onBlur = () => flush(false)
		const onExit = () => flush(true)

		document.addEventListener('visibilitychange', onVisibilityChange)
		window.addEventListener('blur', onBlur)
		window.addEventListener('beforeunload', onExit)
		window.addEventListener('pagehide', onExit)
		// 插件隐藏到后台或完全退出时触发，没有返回清理函数
		pluginOutFlush = () => flush(true)
		registerPluginOutOnce()

		return () => {
			cleanupDocumentListener()
			cleanupSessionListener()
			document.removeEventListener('visibilitychange', onVisibilityChange)
			window.removeEventListener('blur', onBlur)
			window.removeEventListener('beforeunload', onExit)
			window.removeEventListener('pagehide', onExit)
			flush(true)
			pluginOutFlush = null
		}
	}, [store])

	if (loadingState.status === 'loading') {
		return (
			<LoadingScreen>
				<DefaultSpinner />
			</LoadingScreen>
		)
	}

	if (loadingState.status === 'error') {
		return <ErrorScreen>{loadingState.error}</ErrorScreen>
	}

	return (
		<Tldraw
			store={store}
			assetUrls={assetUrls}
			inferDarkMode
			overrides={overrides}
			components={tldrawComponents}
			onMount={handleMount}
		/>
	)
}

export default App
