// src/service/ProductService.ts
export interface Product {
    id: number;
    code: string;
    name: string;
    description: string;
    image: string;
    price: number;
    category: string;
    quantity: number;
    inventoryStatus: 'INSTOCK' | 'LOWSTOCK' | 'OUTOFSTOCK';
    rating: number;
}

export class ProductService {
    private products: Product[] = [
        { id: 1, code: 'f230fh0g3', name: 'Bamboo Watch', description: 'Product Description', image: 'bamboo-watch.jpg', price: 65, category: 'Accessories', quantity: 24, inventoryStatus: 'INSTOCK', rating: 5 },
        { id: 2, code: 'nvklal433', name: 'Black Watch', description: 'Product Description', image: 'black-watch.jpg', price: 72, category: 'Accessories', quantity: 61, inventoryStatus: 'INSTOCK', rating: 4 },
        { id: 3, code: 'zz27cz54c', name: 'Blue Band', description: 'Product Description', image: 'blue-band.jpg', price: 79, category: 'Fitness', quantity: 2, inventoryStatus: 'LOWSTOCK', rating: 3 },
        { id: 4, code: 'h7z5543qg', name: 'Blue T-Shirt', description: 'Product Description', image: 'blue-t-shirt.jpg', price: 29, category: 'Clothing', quantity: 25, inventoryStatus: 'INSTOCK', rating: 5 },
        { id: 5, code: '68l65124k', name: 'Bracelet', description: 'Product Description', image: 'bracelet.jpg', price: 15, category: 'Accessories', quantity: 73, inventoryStatus: 'INSTOCK', rating: 4 },
        { id: 6, code: '396sg234v', name: 'Brown Purse', description: 'Product Description', image: 'brown-purse.jpg', price: 120, category: 'Accessories', quantity: 0, inventoryStatus: 'OUTOFSTOCK', rating: 4 },
        { id: 7, code: 'z45q6523c', name: 'Chakra Bracelet', description: 'Product Description', image: 'chakra-bracelet.jpg', price: 32, category: 'Accessories', quantity: 5, inventoryStatus: 'LOWSTOCK', rating: 3 },
        { id: 8, code: 'k8725354b', name: 'Galaxy Earrings', description: 'Product Description', image: 'galaxy-earrings.jpg', price: 34, category: 'Accessories', quantity: 23, inventoryStatus: 'INSTOCK', rating: 5 },
        { id: 9, code: 'g5435345x', name: 'Game Controller', description: 'Product Description', image: 'game-controller.jpg', price: 99, category: 'Electronics', quantity: 2, inventoryStatus: 'LOWSTOCK', rating: 4 },
        { id: 10, code: 'd5435345f', name: 'Gaming Set', description: 'Product Description', image: 'gaming-set.jpg', price: 299, category: 'Electronics', quantity: 63, inventoryStatus: 'INSTOCK', rating: 3 }
    ];

    /**
     * 获取全部商品（不带分页）
     */
    getProducts(): Promise<Product[]> {
        return Promise.resolve([...this.products]);
    }

    /**
     * 模拟后端分页+排序+筛选，适配 DataTable lazy 懒加载模式
     * @param params { page, rows, sortField, sortOrder, filters }
     */
    getProductsLazy(params: {
        page: number;
        rows: number;
        sortField?: keyof Product;
        sortOrder?: 1 | -1;
        filters?: Record<string, { value: string; matchMode: string }>;
    }): Promise<{ data: Product[]; totalRecords: number }> {
        let result = [...this.products];

        // 简单筛选（文本contains）
        if (params.filters) {
            Object.entries(params.filters).forEach(([field, filter]) => {
                if (filter.value) {
                    const key = field as keyof Product;
                    result = result.filter(item =>
                        String(item[key]).toLowerCase().includes(String(filter.value).toLowerCase())
                    );
                }
            });
        }

        // 排序
        if (params.sortField && params.sortOrder) {
            result.sort((a, b) => {
                const aVal = a[params.sortField!];
                const bVal = b[params.sortField!];
                if (aVal < bVal) return -1 * params.sortOrder!;
                if (aVal > bVal) return 1 * params.sortOrder!;
                return 0;
            });
        }

        const totalRecords = result.length;
        // 分页切片
        const start = params.page * params.rows;
        const data = result.slice(start, start + params.rows);

        return Promise.resolve({ data, totalRecords });
    }

    getProduct(id: number): Promise<Product | undefined> {
        return Promise.resolve(this.products.find(p => p.id === id));
    }
}
