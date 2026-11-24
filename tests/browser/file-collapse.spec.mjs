import { test, expect } from '@playwright/test'

async function openFile(page, { lang = 'zh', layout = 'unified', scope = 'uncommitted', rows = 160 } = {}) {
  await page.goto(`/?lang=${lang}&collapseRows=${rows}`)
  const surface = page.locator('#review-surface')
  await page.evaluate(layout => window.fixture.form.mutate([{ path: ['reviewSettings', 'layout'], value: layout }]), layout)
  if (scope === 'uncommitted') {
    await page.evaluate(() => window.fixture.updateGitFiles('D:/fixture/core', ['service.ts', 'following.ts']))
    await surface.getByRole('combobox', { name: lang === 'zh' ? '审查范围' : 'Review scope' }).selectOption(scope)
    await surface.getByRole('combobox', { name: lang === 'zh' ? '仓库' : 'Repository' }).selectOption('D:/fixture/core')
  } else {
    await surface.getByRole('combobox', { name: lang === 'zh' ? '审查范围' : 'Review scope' }).selectOption(scope)
  }
  const file = surface.locator('li').filter({ has: page.locator('[title="service.ts"], [title="core/service.ts"]') }).first()
  const header = file.locator(':scope > div').first()
  const toggle = scope === 'uncommitted' ? header.getByRole('button', { name: /service\.ts$/ }) : header
  await toggle.click()
  await expect(file.locator('[data-diff]')).toBeVisible()
  await expect(file.locator('[data-diff]')).toHaveAttribute('data-diff-layout', layout)
  return { surface, file, header, toggle }
}

async function scrollIntoFile(file) {
  await file.evaluate(element => {
    const scroller = element.closest('[data-review-scroll]')
    scroller.scrollTop += element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 700
  })
}

async function headingPosition(header) {
  return header.evaluate(element => {
    const scroller = element.closest('[data-review-scroll]')
    return { top: element.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
      bottom: element.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom }
  })
}

async function rightClickVisibleCode(page, file) {
  const point = await file.evaluate(element => {
    const scroller = element.closest('[data-review-scroll]').getBoundingClientRect()
    const headerBottom = element.firstElementChild.getBoundingClientRect().bottom
    const code = [...element.querySelectorAll('[data-diff-code]')].find(node => {
      const box = node.getBoundingClientRect()
      return box.top > headerBottom + 10 && box.bottom < scroller.bottom - 10 && box.width > 0
    })
    if (!code) throw new Error('No visible code row')
    const box = code.getBoundingClientRect()
    return { x: box.left + 20, y: box.top + box.height / 2 }
  })
  await page.mouse.click(point.x, point.y, { button: 'right' })
}

for (const lang of ['zh', 'en']) {
  for (const layout of ['unified', 'split']) {
    for (const scope of ['uncommitted', 'session']) {
      test(`sticky heading and context menu collapse only this file (${lang}, ${layout}, ${scope})`, async ({ page }) => {
        const errors = []
        page.on('pageerror', error => errors.push(error.message))
        const { surface, file, header, toggle } = await openFile(page, { lang, layout, scope })
        const collapse = header.getByRole('button', { name: lang === 'zh' ? '收起文件' : 'Collapse file', exact: true })
        const shellPosition = await page.evaluate(() => window.scrollY)
        await scrollIntoFile(file)
        await expect.poll(async () => (await headingPosition(header)).top).toBeCloseTo(0, 0)
        await collapse.click()
        await expect(file.locator('[data-diff]')).toHaveCount(0)
        await expect(toggle).toHaveAttribute('aria-expanded', 'false')
        await expect(toggle).toBeFocused()
        expect((await headingPosition(header)).top).toBeGreaterThanOrEqual(0)
        expect((await headingPosition(header)).bottom).toBeLessThanOrEqual(0)
        expect(await page.evaluate(() => window.scrollY)).toBe(shellPosition)

        await toggle.click()
        if (scope === 'uncommitted') await surface.getByRole('button', { name: /following\.ts$/ }).click()
        await scrollIntoFile(file)
        await rightClickVisibleCode(page, file)
        const menu = page.getByRole('menu')
        await expect(menu.getByText(lang === 'zh' ? '复制选中的内容' : 'Copy selected content', { exact: true })).toBeVisible()
        await menu.getByText(lang === 'zh' ? '收起当前文件' : 'Collapse current file', { exact: true }).click()
        await expect(menu).toHaveCount(0)
        await expect(file.locator('[data-diff]')).toHaveCount(0)
        await expect(toggle).toBeFocused()
        expect((await headingPosition(header)).top).toBeGreaterThanOrEqual(0)
        expect((await headingPosition(header)).bottom).toBeLessThanOrEqual(0)
        if (scope === 'uncommitted') {
          await expect(surface.locator('[data-diff]')).toHaveCount(1)
          await expect(surface.getByRole('button', { name: /following\.ts$/ })).toHaveAttribute('aria-expanded', 'true')
        }
        expect(await page.evaluate(() => window.scrollY)).toBe(shellPosition)
        expect(errors).toEqual([])
      })
    }
  }
}

test('file-only menu works on hunk headings and keyboard focus; inputs retain their own menu', async ({ page }) => {
  const { file, header, toggle } = await openFile(page)
  const diff = file.locator('[data-diff]')
  await diff.getByText(/^@@/).first().click({ button: 'right' })
  await page.getByRole('menu').getByText('收起当前文件', { exact: true }).click()
  await expect(toggle).toBeFocused()
  await toggle.click()
  await diff.focus()
  await diff.press('Shift+F10')
  await page.getByRole('menu').getByText('收起当前文件', { exact: true }).click()
  await expect(toggle).toBeFocused()
  await toggle.click()
  await diff.getByRole('button', { name: '搜索', exact: true }).click()
  await diff.getByRole('searchbox').fill('newValue')
  await diff.getByRole('searchbox').click({ button: 'right' })
  await expect(page.getByRole('menu')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await header.getByRole('button', { name: '收起文件', exact: true }).focus()
  await page.keyboard.press('Enter')
  await expect(diff).toHaveCount(0)
})

test('sticky heading switches with files and stays usable in a narrow pane', async ({ page }) => {
  const { surface, file, header } = await openFile(page)
  await surface.getByRole('button', { name: /following\.ts$/ }).click()
  const following = surface.locator('li').filter({ has: page.locator('[title="following.ts"]') })
  await scrollIntoFile(following)
  await expect.poll(async () => (await headingPosition(following.locator(':scope > div').first())).top).toBeCloseTo(0, 0)
  expect((await headingPosition(header)).top).toBeLessThan(0)
  await page.getByRole('button', { name: '400px', exact: true }).click()
  await scrollIntoFile(file)
  const button = header.getByRole('button', { name: '收起文件', exact: true })
  await expect(button).toBeVisible()
  expect(await header.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
  await page.screenshot({ path: test.info().outputPath('sticky-file-narrow.png') })
  await button.click()
  await expect(file.locator('[data-diff]')).toHaveCount(0)
})

test('context collapse works inside a virtualized file', async ({ page }) => {
  const { file, toggle } = await openFile(page, { rows: 700, layout: 'split' })
  const viewport = file.locator('[data-virtual-row]').first().locator('..')
  await viewport.evaluate(element => { element.scrollTop = 3000 })
  await expect.poll(async () => Number(await file.locator('[data-virtual-row]').first().getAttribute('data-virtual-row'))).toBeGreaterThan(0)
  await rightClickVisibleCode(page, file)
  await page.getByRole('menu').getByText('收起当前文件', { exact: true }).click()
  await expect(file.locator('[data-diff]')).toHaveCount(0)
  await expect(toggle).toBeFocused()
})

test('English session heading fits a narrow pane and its collapse button supports the keyboard', async ({ page }) => {
  const { file, header, toggle } = await openFile(page, { lang: 'en', scope: 'session' })
  await page.getByRole('button', { name: '400px', exact: true }).click()
  await scrollIntoFile(file)
  expect(await header.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
  const button = header.getByRole('button', { name: 'Collapse file', exact: true })
  await page.screenshot({ path: test.info().outputPath('sticky-session-narrow.png') })
  await button.focus()
  await page.keyboard.press('Enter')
  await expect(file.locator('[data-diff]')).toHaveCount(0)
  await expect(toggle).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(file.locator('[data-diff]')).toBeVisible()
})
