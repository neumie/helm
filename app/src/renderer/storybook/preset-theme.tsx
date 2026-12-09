import type { Decorator } from '@storybook/react-vite'
import { useEffect } from 'react'
import type { THEME_PRESETS } from '../../theme-presets'
import { applyPresetTheme } from '../terminal-workspace-fixtures'

/** Story only: the story under a bundled theme preset (tokens inline on :root, restored on leave). */
function PresetTheme({ id, children }: { id: keyof typeof THEME_PRESETS; children: React.ReactNode }) {
	useEffect(() => applyPresetTheme(id).restore, [id])
	return children
}

export function withPresetTheme(id: keyof typeof THEME_PRESETS): Decorator {
	return Story => (
		<PresetTheme id={id}>
			<Story />
		</PresetTheme>
	)
}
