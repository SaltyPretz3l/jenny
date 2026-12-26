import json

import pytest

from scripts.checks import check_raw_html_writes as checker


@pytest.mark.parametrize(
    "source",
    [
        "el.innerHTML = '';",
        'el.innerHTML = "";',
        "if (x) { el.innerHTML = ''; return; }",
        "el.innerHTML = '<div class=\"a\"></div>';",
        "el.innerHTML = `<p>fixed</p>`;",
        "el.outerHTML = '<span></span>';",
        "el.insertAdjacentHTML('beforeend', '<span hidden></span>');",
        "setStaticHtml(el, '<p>fixed</p>');",
        "stringUtils.setStaticHtml(host, `<b>x</b>`);",
        "// el.innerHTML = html;",
        " * el.innerHTML = html;",
        "el.replaceChildren();",
        "if (el.innerHTML === html) {}",
        "el.innerHTML = '';\n+x;",
        "Object.assign(el, { innerHTML: '' });",
        "/* el.innerHTML = html; */",
        "return x ? popover.innerHTML : '';",
        "const glance = { html: el.innerHTML };",
        "const { innerHTML } = el;",
        "const render = ({ innerHTML, id }) => id;",
    ],
)
def test_clears_literals_and_helpers_are_not_raw(source):
    assert checker.raw_writes_in_text(source) == []


@pytest.mark.parametrize(
    "source",
    [
        "el.innerHTML = html;",
        "el.innerHTML = '<b>' + escapeHtml(name) + '</b>';",
        "el.innerHTML = `<b>${name}</b>`;",
        "el.innerHTML = cond ? '' : html;",
        "el.outerHTML = markup;",
        "el.insertAdjacentHTML('beforeend', markup);",
        "el.insertAdjacentHTML(pos(a, b), `<i>${x}</i>`);",
        "setStaticHtml(el, markup);",
        "el.innerHTML = ''\n  + '<div>' + body;",
        "el.innerHTML = '<div>'\n  + body;",
        "el.innerHTML = `<div>\n${body}</div>`;",
    ],
)
def test_runtime_markup_is_raw(source):
    assert checker.raw_writes_in_text(source) == [1]


def _repo(tmp_path, monkeypatch, files, baseline):
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    for name, text in files.items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    baseline_path = tmp_path / checker.BASELINE_RELATIVE_PATH
    baseline_path.parent.mkdir(parents=True, exist_ok=True)
    baseline_path.write_text(json.dumps({"version": 1, "files": baseline}), encoding="utf-8")


@pytest.mark.parametrize(
    "source",
    [
        "el.innerHTML += html;",
        "el.innerHTML += `<li>${name}</li>`;",
        "el['innerHTML'] = html;",
        'el["outerHTML"] = html;',
        "Object.assign(el, { innerHTML: html });",
        "Object.assign(el, { innerHTML });",
        "Object.assign(el, { 'innerHTML': html });",
        "/* JB-271 */ el.innerHTML = html;",
    ],
)
def test_jb271_other_raw_write_forms_are_counted(source):
    assert checker.raw_writes_in_text(source) == [1]


@pytest.mark.parametrize(
    "source",
    [
        "*/ el.innerHTML = x;",
        "el.innerHTML /* note */ = x;",
        "el.innerHTML /* a */ += /* b */ x;",
        "el.setHTMLUnsafe(html);",
        "el.setHTMLUnsafe(`<i>${x}</i>`);",
        "Reflect.set(el, 'innerHTML', x);",
        'Reflect.set(getHost(a, b), "outerHTML", `<i>${x}</i>`);',
    ],
)
def test_jb299_missed_write_forms_are_counted(source):
    assert checker.raw_writes_in_text(source) == [1]


def test_jb299_write_after_a_block_comment_end_line_is_counted():
    assert checker.raw_writes_in_text("/*\n * note\n */ el.innerHTML = x;\n") == [3]


@pytest.mark.parametrize(
    "source",
    [
        "const { innerHTML: html } = node;",
        "const { id, innerHTML: html = '' } = node;",
        "const render = ({ innerHTML: html, id }) => id;",
        "const text = `${innerHTML}`;",
        "const text = `<p>${el.innerHTML}</p>`;",
        "el.setHTMLUnsafe('<b>fixed</b>');",
        "Reflect.set(el, 'innerHTML', '');",
        "Reflect.set(el, 'title', value);",
        "*/ el.replaceChildren();",
    ],
)
def test_jb299_reads_and_clears_are_not_raw(source):
    assert checker.raw_writes_in_text(source) == []


def test_a_new_raw_write_fails(tmp_path, monkeypatch, capsys):
    _repo(
        tmp_path,
        monkeypatch,
        {"renderer/a.js": "a.innerHTML = html;\n", "renderer/b.js": "b.innerHTML = x;\n"},
        {"renderer/a.js": 1},
    )

    assert checker.main([]) == 1
    output = capsys.readouterr().out
    assert "renderer/b.js: 1 raw HTML writes, baseline 0 (lines 1)" in output


def test_a_write_moved_between_files_still_fails(tmp_path, monkeypatch, capsys):
    _repo(
        tmp_path,
        monkeypatch,
        {"renderer/a.js": "", "renderer/b.js": "b.innerHTML = x;\n"},
        {"renderer/a.js": 1},
    )

    assert checker.main([]) == 1
    output = capsys.readouterr().out
    assert "renderer/b.js: 1 raw HTML writes, baseline 0" in output
    assert "renderer/a.js: 0 raw HTML writes, below baseline 1" in output


def test_at_baseline_passes(tmp_path, monkeypatch, capsys):
    _repo(tmp_path, monkeypatch, {"renderer/a.js": "a.innerHTML = html;\n"}, {"renderer/a.js": 1})

    assert checker.main([]) == 0
    assert "PASS: raw HTML writes at baseline (1 in 1 files)" in capsys.readouterr().out


def test_write_baseline_lowers_and_refuses_a_rise(tmp_path, monkeypatch, capsys):
    _repo(
        tmp_path,
        monkeypatch,
        {"renderer/a.js": "a.innerHTML = html;\n"},
        {"renderer/a.js": 2},
    )
    assert checker.main(["--write-baseline"]) == 0
    assert checker.load_baseline() == {"renderer/a.js": 1}

    (tmp_path / "renderer/b.js").write_text("b.innerHTML = x;\n", encoding="utf-8")
    assert checker.main(["--write-baseline"]) == 1
    assert "renderer/b.js: 1 > 0" in capsys.readouterr().out
    assert checker.load_baseline() == {"renderer/a.js": 1}


def test_real_repo_passes(capsys):
    assert checker.main([]) == 0
    assert "PASS: raw HTML writes at baseline" in capsys.readouterr().out
