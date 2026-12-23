import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compactUiElements, parseCurrentFocus, parseUiAutomator } from '../lib/providers/ui.js'

const NESTED_SCREEN = [
  '<hierarchy rotation="0">',
  '<node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">',
  '  <node text="Title" class="android.widget.TextView" bounds="[0,0][1080,100]"/>',
  '  <node class="android.widget.Button" bounds="[20,20][120,80]" clickable="true"/>',
  '  <node class="android.widget.EditText" bounds="[20,20][300,80]"/>',
  '  <node class="android.widget.ScrollView" bounds="[0,100][1080,2000]" scrollable="true" checkable="true" checked="true" long-clickable="true" focusable="true"/>',
  '  <node class="android.widget.SeekBar" bounds="[0,2000][1080,2100]"/>',
  '  <node text="Tiny" class="android.view.View" bounds="[0,0][1,1]"/>',
  '  <node text="NoBounds" class="android.view.View"/>',
  '  <node text="Dup" class="android.widget.FrameLayout" bounds="[50,300][300,500]" focusable="true">',
  '    <node text="Dup" class="android.widget.TextView" bounds="[50,300][300,500]"/>',
  '  </node>',
  '  <node content-desc="Scan" class="android.view.View" bounds="[0,2300][100,2400]"/>',
  '</node>',
  '</hierarchy>',
].join('')

test('parseUiAutomator records nesting depth and action flags', () => {
  const raw = parseUiAutomator(NESTED_SCREEN)
  const title = raw.find((item) => item.text === 'Title')
  assert.equal(title?.depth, 1)
  const button = raw.find((item) => item.className === 'android.widget.Button')
  assert.equal(button?.clickable, true)
  assert.equal(button?.depth, 1)
  const scroll = raw.find((item) => item.className === 'android.widget.ScrollView')
  assert.equal(scroll?.scrollable, true)
  assert.equal(scroll?.checkable, true)
  assert.equal(scroll?.checked, true)
  assert.equal(scroll?.longClickable, true)
  assert.equal(scroll?.focusable, true)
  assert.equal(scroll?.editable, false)
  assert.equal(raw.find((item) => item.className === 'android.widget.EditText')?.editable, true)
  const dup = raw.filter((item) => item.text === 'Dup')
  assert.deepEqual(dup.map((item) => item.depth), [1, 2])
})

test('compactUiElements drops layout noise and orders by position', () => {
  const compact = compactUiElements(parseUiAutomator(NESTED_SCREEN))
  assert.deepEqual(compact.map((item) => item.index), [0, 1, 2, 3, 4, 5])
  assert.deepEqual(compact.map((item) => item.text ?? item.contentDescription ?? item.className), [
    'Title',
    'android.widget.Button',
    'android.widget.EditText',
    'android.widget.ScrollView',
    'Dup',
    'Scan',
  ])
  // The duplicate text/bounds node keeps its deeper TextView child, not the
  // focusable FrameLayout ancestor it shares the key with.
  assert.equal(compact[4]?.className, 'android.widget.TextView')
  assert.equal(compact[4]?.depth, 2)
  assert.ok(compact.every((item) => item.bounds !== undefined && (item.bounds.right - item.bounds.left) * (item.bounds.bottom - item.bounds.top) >= 9))
})

test('parseCurrentFocus reads mCurrentFocus and falls back to mFocusedApp', () => {
  assert.deepEqual(parseCurrentFocus('  mCurrentFocus=Window{1a2b3c u0 com.example.app/com.example.app.MainActivity}'), {
    package: 'com.example.app',
    activity: 'com.example.app.MainActivity',
  })
  assert.deepEqual(parseCurrentFocus('mFocusedApp=ActivityRecord{123 u0 com.example/.Launcher t1}'), {
    package: 'com.example',
    activity: '.Launcher',
  })
  assert.equal(parseCurrentFocus('mCurrentFocus=null'), undefined)
  assert.equal(parseCurrentFocus(''), undefined)
})
