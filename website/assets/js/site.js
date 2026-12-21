// All routes, source snippets and section links remain available without JavaScript.
(() => {
    const nav = document.querySelector('.site-nav');
    const toggle = nav.querySelector('.menu-toggle');
    const closeMenu = () => toggle.setAttribute('aria-expanded', 'false');
    toggle.hidden = false;
    toggle.addEventListener('click', () => {
        toggle.setAttribute('aria-expanded', String(toggle.getAttribute('aria-expanded') !== 'true'));
    });
    nav.addEventListener('keydown', event => {
        if (event.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') {
            closeMenu();
            toggle.focus();
        }
    });
    document.addEventListener('click', event => {
        if (!nav.contains(event.target) || event.target.closest('a')) closeMenu();
    });
    document.addEventListener('focusin', event => {
        if (!nav.contains(event.target)) closeMenu();
    });

    const contents = document.querySelector('.contents');
    if (contents && 'ResizeObserver' in window) {
        // Mirror the reading column breakpoint, including changes in text size.
        let wide;
        const observer = new ResizeObserver(([entry]) => {
            const next = entry.contentRect.width >= 58 * parseFloat(getComputedStyle(entry.target).fontSize);
            if (next !== wide) contents.open = next;
            wide = next;
        });
        observer.observe(document.querySelector('main'));
    }

    const filter = document.querySelector('.filter-tools');
    if (filter) {
        const input = filter.querySelector('input');
        const output = filter.querySelector('output');
        const clear = filter.querySelector('button');
        const table = document.querySelector('#tools table');
        const rows = Array.from(table.tBodies[0].rows, row => ({
            row,
            text: Array.from(row.cells, cell => cell.textContent).join(' ').toLowerCase()
        }));
        const update = () => {
            const terms = input.value.trim().toLowerCase().split(/\s+/);
            let matches = 0;
            for (const {row, text} of rows) {
                row.hidden = !terms.every(term => text.includes(term));
                if (!row.hidden) matches++;
            }
            table.parentElement.hidden = matches === 0;
            output.textContent = matches ? matches + ' of ' + rows.length + ' tools' : 'No matches. Try another name or chain.';
            clear.hidden = !input.value;
        };
        input.addEventListener('input', update);
        clear.addEventListener('click', () => {
            input.value = '';
            update();
            input.focus();
        });
        filter.hidden = false;
        update();
    }

    // Preserve native row and column relationships when a narrow table stacks.
    document.querySelectorAll('.table-wrap table').forEach(table => {
        const labels = Array.from(table.tHead.rows[0].cells, header => header.textContent);
        const roles = {thead: 'rowgroup', tbody: 'rowgroup', tr: 'row', td: 'cell', th: 'columnheader'};
        table.setAttribute('role', 'table');
        table.querySelectorAll('thead,tbody,tr,td,th').forEach(node => {
            node.setAttribute('role', roles[node.localName]);
            if (node.localName !== 'td') return;
            const label = document.createElement('span');
            label.className = 'cell-label';
            label.setAttribute('aria-hidden', 'true');
            label.textContent = labels[node.cellIndex];
            node.prepend(label);
        });
        table.classList.add('adaptive');
        table.parentElement.removeAttribute('tabindex');
    });

    document.querySelectorAll('pre > code').forEach((source, index) => {
        const pre = source.parentElement;
        const label = document.createElement('span');
        label.id = 'snippet-' + (index + 1);
        label.textContent = pre.dataset.label || 'Code';
        const frame = document.createElement('div');
        const header = document.createElement('div');
        const copy = document.createElement('button');
        const feedback = document.createElement('span');
        frame.className = 'code-window';
        header.className = 'code-header';
        copy.className = 'copy-btn';
        copy.type = 'button';
        copy.textContent = 'Copy';
        copy.setAttribute('aria-describedby', label.id);
        feedback.className = 'copy-feedback';
        feedback.setAttribute('role', 'status');
        header.append(label, copy);
        pre.before(frame);
        frame.append(header, pre, feedback);

        let timer;
        copy.addEventListener('click', async () => {
            clearTimeout(timer);
            feedback.textContent = '';
            try {
                await navigator.clipboard.writeText(source.textContent);
                copy.textContent = 'Copied';
                feedback.classList.add('sr-only');
                feedback.textContent = label.textContent + ' copied.';
                timer = setTimeout(() => {
                    copy.textContent = 'Copy';
                    feedback.textContent = '';
                }, 2200);
            } catch {
                // Users can still copy the original text in a restricted browser.
                const range = document.createRange();
                range.selectNodeContents(source);
                const selection = window.getSelection();
                selection.removeAllRanges();
                selection.addRange(range);
                copy.textContent = 'Copy';
                feedback.classList.remove('sr-only');
                feedback.textContent = 'Clipboard access is unavailable. Use Copy on the selected text.';
            }
        });
    });
})();
