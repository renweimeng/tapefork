document.body.classList.add('redacted')
share(app)
document.addEventListener('click', (e) => {
  const type = e.target.closest('button')?.dataset.save
  if (type) exportCard(type).catch(() => toast('Export failed. Try SVG.'))
})
