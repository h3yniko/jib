/** Renders a one-service compose file for a Docker Hub image and requested persistent paths. */
export function addRenderDockerHubCompose(image: string, persistPaths: string[]): string {
  const lines = ['services:', '  app:', `    image: ${image}`, '    restart: unless-stopped']
  if (persistPaths.length > 0) {
    lines.push('    volumes:')
    for (const [index, path] of persistPaths.entries()) {
      lines.push(`      - app-data-${index + 1}:${path}`)
    }
    lines.push('volumes:')
    for (const [index] of persistPaths.entries()) {
      lines.push(`  app-data-${index + 1}: {}`)
    }
  }
  return `${lines.join('\n')}\n`
}
