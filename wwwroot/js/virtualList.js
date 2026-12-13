/**
 * MDSK TV - Ultra-Fluid 60fps Virtual List & Virtual Grid
 * Renders only visible items in the DOM so 50,000+ channels/movies scroll without stutter.
 */

export class VirtualList {
    constructor(container, { rowHeight = 62, overscan = 6, renderRow }) {
        this.container = container;
        this.rowHeight = rowHeight;
        this.overscan = overscan;
        this.renderRow = renderRow;
        this.items = [];
        this._rafPending = false;

        this.spacer = document.createElement('div');
        this.spacer.className = 'virtual-spacer';
        this.content = document.createElement('div');
        this.content.className = 'virtual-content';
        this.spacer.appendChild(this.content);

        this.container.innerHTML = '';
        this.container.appendChild(this.spacer);

        this._onScroll = () => this._scheduleRender();
        this.container.addEventListener('scroll', this._onScroll, { passive: true });
        this._ro = new ResizeObserver(() => this._scheduleRender());
        this._ro.observe(this.container);
    }

    setItems(items, resetScroll = false) {
        this.items = items || [];
        this.spacer.style.height = `${this.items.length * this.rowHeight}px`;
        if (resetScroll) this.container.scrollTop = 0;
        this._renderNow();
    }

    refresh() {
        this._renderNow();
    }

    scrollToIndex(index) {
        if (index < 0 || index >= this.items.length) return;
        const targetTop = index * this.rowHeight;
        const viewH = this.container.clientHeight;
        if (targetTop < this.container.scrollTop || targetTop + this.rowHeight > this.container.scrollTop + viewH) {
            this.container.scrollTop = Math.max(0, targetTop - viewH / 2 + this.rowHeight / 2);
        }
    }

    _scheduleRender() {
        if (this._rafPending) return;
        this._rafPending = true;
        requestAnimationFrame(() => {
            this._rafPending = false;
            this._renderNow();
        });
    }

    _renderNow() {
        const total = this.items.length;
        if (total === 0) {
            this.content.innerHTML = '';
            this.content.style.transform = 'translateY(0px)';
            return;
        }

        const scrollTop = this.container.scrollTop;
        const height = this.container.clientHeight || 500;
        const start = Math.max(0, Math.floor(scrollTop / this.rowHeight) - this.overscan);
        const end = Math.min(total - 1, Math.ceil((scrollTop + height) / this.rowHeight) + this.overscan);

        const frag = document.createDocumentFragment();
        for (let i = start; i <= end; i++) {
            const el = this.renderRow(this.items[i], i);
            el.style.height = `${this.rowHeight}px`;
            frag.appendChild(el);
        }

        this.content.style.transform = `translate3d(0, ${start * this.rowHeight}px, 0)`;
        this.content.replaceChildren(frag);
    }
}

export class VirtualGrid {
    constructor(container, { minCardWidth = 175, cardHeight = 290, gap = 16, overscanRows = 2, renderCard }) {
        this.container = container;
        this.minCardWidth = minCardWidth;
        this.cardHeight = cardHeight;
        this.gap = gap;
        this.overscanRows = overscanRows;
        this.renderCard = renderCard;
        this.items = [];
        this.cols = 4;
        this._rafPending = false;

        this.spacer = document.createElement('div');
        this.spacer.className = 'virtual-spacer';
        this.grid = document.createElement('div');
        this.grid.className = 'virtual-grid-layer';
        this.spacer.appendChild(this.grid);

        this.container.innerHTML = '';
        this.container.appendChild(this.spacer);

        this.container.addEventListener('scroll', () => this._scheduleRender(), { passive: true });
        this._ro = new ResizeObserver(() => this._scheduleRender());
        this._ro.observe(this.container);
    }

    setItems(items, resetScroll = false) {
        this.items = items || [];
        if (resetScroll) this.container.scrollTop = 0;
        this._renderNow();
    }

    _scheduleRender() {
        if (this._rafPending) return;
        this._rafPending = true;
        requestAnimationFrame(() => {
            this._rafPending = false;
            this._renderNow();
        });
    }

    _renderNow() {
        const total = this.items.length;
        const width = Math.max(200, this.container.clientWidth - 20);
        const effMinW = width < 520 ? 140 : this.minCardWidth;
        const effCardH = width < 520 ? 235 : this.cardHeight;
        this.cols = Math.max(2, Math.floor((width + this.gap) / (effMinW + this.gap)));
        const rowStride = effCardH + this.gap;
        const totalRows = Math.ceil(total / this.cols);

        this.spacer.style.height = `${Math.max(0, totalRows * rowStride)}px`;
        this.grid.style.gridTemplateColumns = `repeat(${this.cols}, minmax(0, 1fr))`;
        this.grid.style.gap = `${this.gap}px`;

        if (total === 0) {
            this.grid.replaceChildren();
            this.grid.style.transform = 'translateY(0px)';
            return;
        }

        const scrollTop = this.container.scrollTop;
        const viewH = this.container.clientHeight || 600;
        const startRow = Math.max(0, Math.floor(scrollTop / rowStride) - this.overscanRows);
        const endRow = Math.min(totalRows - 1, Math.ceil((scrollTop + viewH) / rowStride) + this.overscanRows);

        const startIdx = startRow * this.cols;
        const endIdx = Math.min(total - 1, (endRow + 1) * this.cols - 1);

        const frag = document.createDocumentFragment();
        for (let i = startIdx; i <= endIdx; i++) {
            const card = this.renderCard(this.items[i], i);
            card.style.height = `${effCardH}px`;
            frag.appendChild(card);
        }

        this.grid.style.transform = `translate3d(0, ${startRow * rowStride}px, 0)`;
        this.grid.replaceChildren(frag);
    }
}
