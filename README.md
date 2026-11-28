# 相机寄存器语言的事务编译与设备回读

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

字段区间按最低位 0 起算，含两个端点。w1c 和 w0c 标记写何值会清除。observe 表示无副作用的回读。R2-lite 使用 R2 布局。stage 表示暂存，commit 表示组提交。

## 读取资料

使用 Node.js 24.22.2，依赖为标准库。在项目根目录运行 node --test 核对交换资料，运行 node input.mjs 可查看源声明大小及记录根字段。亦可给读取入口传入相同格式的另一个资料目录。manifest.json 保存源声明和记录原始字节的 SHA-256。
