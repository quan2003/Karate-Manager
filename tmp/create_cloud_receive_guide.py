from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor


OUT = r"D:\Boc_tham_karate\docs\HUONG_DAN_NHAN_KET_QUA_QUA_CLOUD_INTERNET.docx"


def set_cell_shading(cell, fill):
    tc_pr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:fill"), fill)
    tc_pr.append(shd)


def set_cell_border(cell, color="D9D9D9"):
    tc_pr = cell._tc.get_or_add_tcPr()
    borders = tc_pr.first_child_found_in("w:tcBorders")
    if borders is None:
        borders = OxmlElement("w:tcBorders")
        tc_pr.append(borders)
    for edge in ("top", "left", "bottom", "right"):
        tag = "w:" + edge
        element = borders.find(qn(tag))
        if element is None:
            element = OxmlElement(tag)
            borders.append(element)
        element.set(qn("w:val"), "single")
        element.set(qn("w:sz"), "6")
        element.set(qn("w:color"), color)


def set_cell_margins(cell, top=110, start=140, bottom=110, end=140):
    tc = cell._tc
    tc_pr = tc.get_or_add_tcPr()
    tc_mar = tc_pr.first_child_found_in("w:tcMar")
    if tc_mar is None:
        tc_mar = OxmlElement("w:tcMar")
        tc_pr.append(tc_mar)
    for m, value in (("top", top), ("start", start), ("bottom", bottom), ("end", end)):
        node = tc_mar.find(qn("w:" + m))
        if node is None:
            node = OxmlElement("w:" + m)
            tc_mar.append(node)
        node.set(qn("w:w"), str(value))
        node.set(qn("w:type"), "dxa")


def set_run(run, size=11, bold=False, color=None):
    run.font.name = "Aptos"
    run._element.rPr.rFonts.set(qn("w:ascii"), "Aptos")
    run._element.rPr.rFonts.set(qn("w:hAnsi"), "Aptos")
    run.font.size = Pt(size)
    run.bold = bold
    if color:
        run.font.color.rgb = RGBColor.from_string(color)


def add_body(doc, text, bold_prefix=None):
    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(6)
    p.paragraph_format.line_spacing = 1.15
    if bold_prefix and text.startswith(bold_prefix):
        set_run(p.add_run(bold_prefix), bold=True)
        set_run(p.add_run(text[len(bold_prefix):]))
    else:
        set_run(p.add_run(text))
    return p


def add_numbered(doc, number, text):
    table = doc.add_table(rows=1, cols=2)
    table.autofit = False
    table.columns[0].width = Cm(0.8)
    table.columns[1].width = Cm(15.7)
    left, right = table.rows[0].cells
    left.width = Cm(0.8)
    right.width = Cm(15.7)
    for cell in (left, right):
        set_cell_border(cell)
        set_cell_margins(cell)
        cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
    set_cell_shading(left, "1D4ED8")
    set_cell_shading(right, "F8FAFC")
    p = left.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_run(p.add_run(str(number)), size=11, bold=True, color="FFFFFF")
    p = right.paragraphs[0]
    p.paragraph_format.space_after = Pt(0)
    p.paragraph_format.line_spacing = 1.08
    set_run(p.add_run(text), size=10.5)
    doc.add_paragraph().paragraph_format.space_after = Pt(0)


doc = Document()
section = doc.sections[0]
section.top_margin = Cm(1.8)
section.bottom_margin = Cm(1.7)
section.left_margin = Cm(2.0)
section.right_margin = Cm(2.0)

styles = doc.styles
styles["Normal"].font.name = "Aptos"
styles["Normal"]._element.rPr.rFonts.set(qn("w:ascii"), "Aptos")
styles["Normal"]._element.rPr.rFonts.set(qn("w:hAnsi"), "Aptos")
styles["Normal"].font.size = Pt(11)
for name, size in (("Title", 22), ("Heading 1", 15), ("Heading 2", 12)):
    styles[name].font.name = "Aptos"
    styles[name]._element.rPr.rFonts.set(qn("w:ascii"), "Aptos")
    styles[name]._element.rPr.rFonts.set(qn("w:hAnsi"), "Aptos")
    styles[name].font.size = Pt(size)
    styles[name].font.color.rgb = RGBColor(0, 0, 0)

title = doc.add_paragraph(style="Title")
title.alignment = WD_ALIGN_PARAGRAPH.CENTER
title.paragraph_format.space_after = Pt(8)
set_run(title.add_run("Hướng dẫn nhận kết quả qua Cloud Internet"), size=22, bold=True)

subtitle = doc.add_paragraph()
subtitle.alignment = WD_ALIGN_PARAGRAPH.CENTER
subtitle.paragraph_format.space_after = Pt(18)
set_run(subtitle.add_run("Dành cho máy Admin nhận kết quả từ các máy Thư ký ở xa"), size=11, color="475569")

add_body(doc, "Chức năng này cho phép máy Admin nhận kết quả trận đấu qua Internet. Cloud hoạt động song song với đồng bộ LAN, nên có thể dùng khi máy Thư ký và máy Admin không ở cùng mạng.")

h = doc.add_paragraph(style="Heading 1")
h.paragraph_format.space_before = Pt(10)
h.paragraph_format.space_after = Pt(6)
set_run(h.add_run("Điều kiện trước khi sử dụng"), size=15, bold=True)

for text in (
    "Máy Admin và máy Thư ký đều có kết nối Internet ổn định.",
    "Máy Admin đã mở đúng giải đấu trong vai trò Admin.",
    "Máy Thư ký đã mở file .kmatch của chính giải đấu đó.",
    "Thư ký phải có Mã nhận Cloud của máy Admin. Mã này là mã riêng, không dùng lại cho giải hoặc máy khác khi chưa được Admin xác nhận.",
):
    p = doc.add_paragraph(style="List Bullet")
    p.paragraph_format.space_after = Pt(3)
    set_run(p.add_run(text))

h = doc.add_paragraph(style="Heading 1")
h.paragraph_format.space_before = Pt(12)
h.paragraph_format.space_after = Pt(8)
set_run(h.add_run("Các bước trên máy Admin"), size=15, bold=True)

steps = [
    "Mở giải đấu cần nhận kết quả. Tại trang giải đấu, tìm khung Nhận kết quả qua Cloud Internet.",
    "Kiểm tra trạng thái Internet. Dấu chấm xanh và dòng Đang lắng nghe kết quả Cloud cho biết máy Admin đang sẵn sàng nhận dữ liệu.",
    "Nhấn Sao chép mã. Gửi Mã nhận Cloud vừa sao chép cho Thư ký bằng kênh riêng như Zalo, Messenger hoặc email.",
    "Không sửa, cắt bớt hoặc gửi nhầm mã. Mã phải được nhập đầy đủ trên máy Thư ký.",
    "Giữ phần mềm và trang giải đấu đang mở trong thời gian thi đấu. Khi có dữ liệu mới, khung Cloud hiển thị số cập nhật đã nhận và thời điểm nhận gần nhất.",
]
for i, text in enumerate(steps, 1):
    add_numbered(doc, i, text)

h = doc.add_paragraph(style="Heading 1")
h.paragraph_format.space_before = Pt(8)
h.paragraph_format.space_after = Pt(6)
set_run(h.add_run("Việc Thư ký cần thực hiện"), size=15, bold=True)

add_body(doc, "Trên màn hình Thư ký, nhấn Cloud. Dán Mã nhận Cloud do Admin cung cấp vào danh sách máy nhận, mỗi mã một dòng. Nhấn Kiểm tra Cloud để xác nhận kết nối, sau đó nhấn Đồng bộ ngay. Sau các trận tiếp theo, Thư ký tiếp tục đồng bộ hoặc để hệ thống gửi theo luồng đang cấu hình.")

h = doc.add_paragraph(style="Heading 1")
h.paragraph_format.space_before = Pt(10)
h.paragraph_format.space_after = Pt(6)
set_run(h.add_run("Xác nhận đã nhận kết quả"), size=15, bold=True)

table = doc.add_table(rows=1, cols=2)
table.autofit = False
table.columns[0].width = Cm(5.1)
table.columns[1].width = Cm(11.4)
headers = table.rows[0].cells
for cell, text in zip(headers, ("Dấu hiệu trên máy Admin", "Ý nghĩa và việc cần làm")):
    set_cell_shading(cell, "1E3A8A")
    set_cell_border(cell)
    set_cell_margins(cell)
    cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
    p = cell.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_run(p.add_run(text), size=10.5, bold=True, color="FFFFFF")
rows = [
    ("Đang lắng nghe kết quả Cloud", "Máy Admin đang có Internet và sẵn sàng nhận. Giữ màn hình này mở."),
    ("Đã nhận ... cập nhật", "Dữ liệu mới đã đến máy Admin. Kiểm tra trận, tỷ số và người thắng trên sơ đồ."),
    ("Đang ngoại tuyến", "Máy Admin đang mất Internet. Kết nối lại Internet; hệ thống sẽ nhận lại dữ liệu khi có kết nối."),
]
for index, row in enumerate(rows):
    cells = table.add_row().cells
    for cell, text in zip(cells, row):
        set_cell_shading(cell, "F1F5F9" if index % 2 == 0 else "FFFFFF")
        set_cell_border(cell)
        set_cell_margins(cell)
        cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
        p = cell.paragraphs[0]
        p.paragraph_format.space_after = Pt(0)
        p.paragraph_format.line_spacing = 1.08
        set_run(p.add_run(text), size=10)

h = doc.add_paragraph(style="Heading 1")
h.paragraph_format.space_before = Pt(12)
h.paragraph_format.space_after = Pt(6)
set_run(h.add_run("Khi chưa nhận được kết quả"), size=15, bold=True)

issues = [
    ("Máy Admin hiện Đang ngoại tuyến", "Kiểm tra Internet của máy Admin, sau đó chờ trạng thái chuyển sang Đang lắng nghe kết quả Cloud."),
    ("Thư ký báo không gửi được", "Yêu cầu Thư ký kiểm tra Internet, dán đúng Mã nhận Cloud và nhấn Kiểm tra Cloud trước khi Đồng bộ ngay."),
    ("Đã nhận cập nhật nhưng kết quả chưa đúng", "Đối chiếu trận, tỷ số và người thắng với biên bản. Báo Thư ký dừng gửi thêm và xử lý theo quyết định của Trưởng trọng tài/Admin."),
    ("Cần dự phòng", "Yêu cầu Thư ký xuất file JSON hoặc Excel và gửi trực tiếp cho Admin để lưu đối chiếu."),
]
for problem, solution in issues:
    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(5)
    p.paragraph_format.line_spacing = 1.12
    set_run(p.add_run(problem + ": "), bold=True)
    set_run(p.add_run(solution))

h = doc.add_paragraph(style="Heading 1")
h.paragraph_format.space_before = Pt(10)
h.paragraph_format.space_after = Pt(6)
set_run(h.add_run("Lưu ý vận hành"), size=15, bold=True)

add_body(doc, "Cloud không thay thế việc kiểm tra kết quả. Sau mỗi lần nhận, Admin cần xác nhận đúng hạng mục, trận đấu, tỷ số và người thắng trước khi công bố hoặc tiếp tục vòng sau.")
add_body(doc, "Mã nhận Cloud nên chỉ gửi cho đúng máy Thư ký được phân công. Khi kết thúc giải, không cần chia sẻ lại mã cho người không có trách nhiệm vận hành.")

footer = section.footer.paragraphs[0]
footer.alignment = WD_ALIGN_PARAGRAPH.CENTER
set_run(footer.add_run("K Sport  |  Hướng dẫn nhận kết quả qua Cloud Internet"), size=8, color="64748B")

doc.core_properties.title = "Hướng dẫn nhận kết quả qua Cloud Internet"
doc.core_properties.subject = "Quy trình nhận kết quả từ máy Thư ký qua Cloud"
doc.core_properties.author = "K Sport"
doc.save(OUT)
print(OUT)
