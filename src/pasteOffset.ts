import {
	Box,
	Vec,
	type Editor,
	type TLContent,
	type TLShape,
	type TLShapeId,
} from 'tldraw'

// 每次粘贴向右下偏移的画布距离
const PASTE_OFFSET_STEP = 16
// 浮点比较容差
const EPSILON = 1e-3

interface PagePoint {
	x: number
	y: number
}

function nearlyEqual(a: number, b: number) {
	return Math.abs(a - b) < EPSILON
}

/**
 * 剪贴板内容的标识：同一份内容重复粘贴时保持不变，复制了别的内容后会变化。
 * 只取图形 id、类型和位置，避免把图片 base64 等大字段参与比较。
 */
function getContentSignature(content: TLContent, rootIds: Set<string>) {
	return content.shapes
		.map((shape) =>
			[
				shape.id,
				shape.type,
				rootIds.has(shape.id) ? 'r' : 'c',
				shape.x.toFixed(2),
				shape.y.toFixed(2),
				shape.rotation.toFixed(4),
			].join(','),
		)
		.sort()
		.join('|')
}

function getPageOrigin(editor: Editor, shape: TLShape): PagePoint {
	const p = editor.getShapePageTransform(shape.id).point()
	return { x: p.x, y: p.y }
}

/**
 * 让键盘 Ctrl/Cmd+V 粘贴的内容与原位置错开，便于看出是否粘贴成功。
 *
 * tldraw 4.2.0 的行为（见 Editor.putContentOntoCurrentPage）：
 * - 键盘粘贴且未按 Shift、未开启“粘贴到光标处”时不传 point；
 *   按住 Shift、开启粘贴到光标处、右键菜单粘贴时会传入 point。
 * - 未传 point 且粘贴目标是页面时：原内容包围盒与当前视野有交集则放回原位置，
 *   否则放到视野中心。
 * - 未传 point 且粘贴目标是画框（或分组）时：放到该父级的中心。
 * - 粘贴与已有画框同样大小的画框时，会在上述落点基础上继续向右平移。
 *
 * 这里只在“未传 point”的粘贴中，对落回原位置、粘贴进父级、以及同样大小画框右移
 * 这几种情况，在 tldraw 最终落点的基础上再向右下偏移；连续粘贴同一份内容时逐次加大偏移。
 * 偏移在 putContentOntoCurrentPage 内部、tldraw 的 editor.run 批次中完成，因此与粘贴属于同一次撤销。
 *
 * 返回卸载时的清理函数。
 */
export function installPasteOffset(editor: Editor) {
	const originalPutExternalContent = editor.putExternalContent
	const originalPutContentOntoCurrentPage = editor.putContentOntoCurrentPage

	// 当前正在处理的 tldraw 内容粘贴（由 putExternalContent 标记）
	let activePaste: { point: PagePoint | undefined } | null = null
	// 连续粘贴计数
	let lastSignature: string | null = null
	let cascadeStep = 0

	const wrappedPutExternalContent: Editor['putExternalContent'] = function (
		info,
		opts,
	) {
		// 只有粘贴画布内复制的 tldraw 内容才处理；外部图片、文本等不改变落点
		if (info.type !== 'tldraw') {
			return originalPutExternalContent.call(editor, info, opts)
		}
		const previous = activePaste
		activePaste = { point: info.point }
		try {
			return originalPutExternalContent.call(editor, info, opts)
		} finally {
			activePaste = previous
		}
	}

	const wrappedPutContentOntoCurrentPage: Editor['putContentOntoCurrentPage'] =
		function (content, opts) {
			const paste = activePaste
			if (!paste) {
				return originalPutContentOntoCurrentPage.call(editor, content, opts)
			}

			// putContentOntoCurrentPage 会改写 content.rootShapeIds（追加新 id），先记录原始根图形
			const rootIds = new Set<string>(content.rootShapeIds)
			const originalRoots = content.shapes
				.filter((shape) => rootIds.has(shape.id))
				.map((shape) => ({ x: shape.x, y: shape.y }))
			const signature = getContentSignature(content, rootIds)
			const pageId = editor.getCurrentPageId()
			const before = new Set<TLShapeId>(editor.getCurrentPageShapeIds())

			const result = originalPutContentOntoCurrentPage.call(
				editor,
				content,
				opts,
			)

			// 指定了落点（Shift 粘贴、粘贴到光标处、右键菜单粘贴）：保持原样
			if (paste.point !== undefined || opts?.point !== undefined) {
				return result
			}

			const createdIds = [...editor.getCurrentPageShapeIds()].filter(
				(id) => !before.has(id),
			)
			if (createdIds.length === 0) return result
			const createdSet = new Set(createdIds)
			const createdShapes = createdIds
				.map((id) => editor.getShape(id))
				.filter((shape): shape is TLShape => !!shape)
			const createdRoots = createdShapes.filter(
				(shape) => !createdSet.has(shape.parentId as TLShapeId),
			)
			if (createdRoots.length === 0 || originalRoots.length === 0) {
				return result
			}

			let shouldOffset = false
			const pastedIntoParent = createdRoots.some(
				(shape) => shape.parentId !== pageId,
			)
			if (pastedIntoParent) {
				// 粘贴进画框/分组：tldraw 放在父级中心，在此基础上偏移
				shouldOffset = true
			} else if (createdRoots.length === originalRoots.length) {
				// 计算相对原始位置的位移（所有根图形的位移一致）
				const sortPoints = (points: PagePoint[]) =>
					[...points].sort((a, b) => a.x - b.x || a.y - b.y)
				const from = sortPoints(originalRoots)
				const to = sortPoints(
					createdRoots.map((shape) => getPageOrigin(editor, shape)),
				)
				const dx = to[0]!.x - from[0]!.x
				const dy = to[0]!.y - from[0]!.y
				const uniform = from.every(
					(p, i) =>
						nearlyEqual(to[i]!.x - p.x, dx) && nearlyEqual(to[i]!.y - p.y, dy),
				)
				if (uniform) {
					const landedOnOriginal = nearlyEqual(dx, 0) && nearlyEqual(dy, 0)
					// 同样大小的画框：tldraw 只向右平移
					const shiftedSameSizeFrame = dx > EPSILON && nearlyEqual(dy, 0)
					if (landedOnOriginal || shiftedSameSizeFrame) {
						// 原始包围盒 = 当前包围盒 - 位移；与视野有交集才说明 tldraw 是按原位置放置的
						// （否则是放到了视野中心，不额外偏移）
						const bounds = Box.Common(
							createdShapes.flatMap(
								(shape) => editor.getShapePageBounds(shape) ?? [],
							),
						)
						const originalBounds = new Box(
							bounds.x - dx,
							bounds.y - dy,
							bounds.w,
							bounds.h,
						)
						shouldOffset = editor
							.getViewportPageBounds()
							.includes(originalBounds)
					}
				}
			}

			if (!shouldOffset) return result

			if (signature === lastSignature) {
				cascadeStep += 1
			} else {
				lastSignature = signature
				cascadeStep = 1
			}
			const distance = PASTE_OFFSET_STEP * cascadeStep

			editor.updateShapes(
				createdRoots.map((shape) => {
					const current = editor.getShape(shape.id) ?? shape
					// 父级有旋转时，把页面坐标系的位移换算到父级局部坐标系
					const parentRotation = editor
						.getShapeParentTransform(current.id)
						.decompose().rotation
					const localDelta = Vec.Rot(
						new Vec(distance, distance),
						-parentRotation,
					)
					return {
						id: current.id,
						type: current.type,
						x: current.x + localDelta.x,
						y: current.y + localDelta.y,
					}
				}),
			)

			return result
		}

	editor.putExternalContent = wrappedPutExternalContent
	editor.putContentOntoCurrentPage = wrappedPutContentOntoCurrentPage

	return () => {
		if (editor.putExternalContent === wrappedPutExternalContent) {
			editor.putExternalContent = originalPutExternalContent
		}
		if (editor.putContentOntoCurrentPage === wrappedPutContentOntoCurrentPage) {
			editor.putContentOntoCurrentPage = originalPutContentOntoCurrentPage
		}
	}
}
