// `/api/dispatcher`: where the dispatcher agent runs (src/dispatcher/target.ts). GET reads it, PUT sets
// it (`helm dispatcher here|set`), DELETE clears it (`helm dispatcher clear`). Helm's main process
// reads it to type a topic brief request into that terminal. Daemon-global, open like the other
// local routes: it names a terminal and grants nothing.

import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import {
	type DispatcherTargetStore,
	clearDispatcherTarget,
	dispatcherTargetInputSchema,
	readDispatcherTarget,
	writeDispatcherTarget,
} from '../../dispatcher/target.js'

export interface DispatcherRouteOptions {
	now?: () => Date
}

export function dispatcherRoutes(db: DispatcherTargetStore, options: DispatcherRouteOptions = {}) {
	const now = options.now ?? (() => new Date())
	const routes = new Hono()

	routes.get('/', c => c.json({ data: { target: readDispatcherTarget(db) } }))

	routes.put('/', bodyLimit({ maxSize: 4 * 1024 }), async c => {
		let raw: unknown
		try {
			raw = await c.req.json()
		} catch {
			return c.json({ error: 'Body must be JSON' }, 400)
		}
		const parsed = dispatcherTargetInputSchema.safeParse(raw)
		if (!parsed.success)
			return c.json(
				{
					error:
						'Expected {"kind":"helm","profile","terminal"} or {"kind":"okena","terminal":"<uuid>"}, optional "name"',
				},
				400,
			)
		return c.json({ data: { target: writeDispatcherTarget(db, parsed.data, now()) } })
	})

	routes.delete('/', c => {
		clearDispatcherTarget(db)
		return c.json({ data: { target: null } })
	})

	return routes
}
