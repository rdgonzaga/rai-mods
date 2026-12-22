// /view [file or folder]: opens viewer.mjs in a terminal pane. No model calls.
export const register = (on) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'view',
      description: 'View an image or video in a pane (no path: the newest one here)',
    })
    return next(e)
  })

  on('command.run', { command: 'view' }, async ($, e) => {
    const path = e.args.trim().replace(/^(["'])(.*)\1$/, '$2')
    const r = await $.process.run(['node', $.plugin.root + '/viewer.mjs', '--pane', '--focus', path || '.'])
    return { text: (r.exitCode === 0 ? r.stdout : r.stderr || r.stdout).trim() || 'The viewer did not start.' }
  })
}
