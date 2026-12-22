from docx import Document
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

OUT = r"D:\Boc_tham_karate\docs\HUONG_DAN_NHAN_KET_QUA_QUA_CLOUD_INTERNET.docx"


def run_style(run, size=11, bold=False, color=None):
    run.font.name = "Aptos"
    run._element.rPr.rFonts.set(qn("w:ascii"), "Aptos")
    run._element.rPr.rFonts.set(qn("w:hAnsi"), "Aptos")
    run.font.size = Pt(size)
    run.bold = bold
    if color:
        run.font.color.rgb = RGBColor.from_string(color)


def cell_fill(cell, color):
    props = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:fill"), color)
    props.append(shd)


def cell_border(cell):
    props = cell._tc.get_or_add_tcPr()
    borders = props.first_child_found_in("w:tcBorders")
    if borders is None:
        borders = OxmlElement("w:tcBorders")
        props.append(borders)
    for side in ("top", "left", "bottom", "right"):
        edge = OxmlElement("w:" + side)
        edge.set(qn("w:val"), "single")
        edge.set(qn("w:sz"), "8")
        edge.set(qn("w:color"), "B8C5D6")
        borders.append(edge)


def cell_padding(cell):
    props = cell._tc.get_or_add_tcPr()
    margins = OxmlElement("w:tcMar")
    for side in ("top", "start", "bottom", "end"):
        edge = OxmlElement("w:" + side)
        edge.set(qn("w:w"), "150")
        edge.set(qn("w:type"), "dxa")
        margins.append(edge)
    props.append(margins)


def para(doc, text="", size=11, bold=False, color=None, align=None, after=6):
    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(after)
    p.paragraph_format.line_spacing = 1.15
    if align is not None:
        p.alignment = align
    run_style(p.add_run(text), size=size, bold=bold, color=color)
    return p


def heading(doc, text):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(13)
    p.paragraph_format.space_after = Pt(7)
    run_style(p.add_run(text), size=15, bold=True)
    return p


def picture_space(doc, caption):
    table = doc.add_table(rows=1, cols=1)
    cell = table.cell(0, 0)
    cell_fill(cell, "F4F7FB")
    cell_border(cell)
    cell_padding(cell)
    cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
    p = cell.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_before = Pt(24)
    p.paragraph_format.space_after = Pt(24)
    run_style(p.add_run("CHÈN ẢNH Ở ĐÂY\n"), size=11, bold=True, color="5B6B7C")
    run_style(p.add_run(caption), size=10, color="5B6B7C")
    para(doc, "", after=3)


def step(doc, number, title, text, image_caption):
    table = doc.add_table(rows=1, cols=2)
    table.autofit = False
    left, right = table.rows[0].cells
    left.width = Cm(0.9)
    right.width = Cm(15.7)
    for cell in (left, right):
        cell_border(cell)
        cell_padding(cell)
        cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.TOP
    cell_fill(left, "1D4ED8")
    cell_fill(right, "FFFFFF")
    p = left.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run_style(p.add_run(str(number)), size=12, bold=True, color="FFFFFF")
    p = right.paragraphs[0]
    p.paragraph_format.space_after = Pt(3)
    run_style(p.add_run(title), size=11.5, bold=True)
    p = right.add_paragraph()
    p.paragraph_format.space_after = Pt(0)
    p.paragraph_format.line_spacing = 1.12
    run_style(p.add_run(text), size=10.5)
    para(doc, "", after=3)
    picture_space(doc, image_caption)


doc = Document()
section = doc.sections[0]
section.top_margin = Cm(1.8)
section.bottom_margin = Cm(1.7)
section.left_margin = Cm(2.0)
section.right_margin = Cm(2.0)

for style in (doc.styles["Normal"], doc.styles["Title"]):
    style.font.name = "Aptos"
    style._element.rPr.rFonts.set(qn("w:ascii"), "Aptos")
    style._element.rPr.rFonts.set(qn("w:hAnsi"), "Aptos")

title = doc.add_paragraph(style="Title")
title.alignment = WD_ALIGN_PARAGRAPH.CENTER
title.paragraph_format.space_after = Pt(8)
run_style(title.add_run("Nhận kết quả qua Cloud Internet"), size=22, bold=True)

para(doc, "Hướng dẫn đơn giản cho người mới", size=12, color="475569", align=WD_ALIGN_PARAGRAPH.CENTER, after=18)

para(doc, "Tài liệu này hướng dẫn cách nhận kết quả từ máy Thư ký qua Internet. Bạn chỉ cần làm lần lượt theo từng bước bên dưới. Các khung CHÈN ẢNH Ở ĐÂY được để trống để bạn tự thêm ảnh màn hình sau này.")

heading(doc, "Trước khi bắt đầu")
for text in (
    "Máy Admin và máy Thư ký đều đang có Internet.",
    "Máy Admin đã mở đúng giải đấu cần nhận kết quả.",
    "Máy Thư ký đã mở file chấm điểm của cùng giải đấu.",
):
    p = doc.add_paragraph(style="List Bullet")
    p.paragraph_format.space_after = Pt(3)
    run_style(p.add_run(text))

heading(doc, "Phần A Trên máy Admin")
para(doc, "Người ở máy Admin thực hiện các bước sau để chuẩn bị nhận kết quả.")

step(doc, 1, "Mở trang giải đấu", "Mở phần mềm, chọn đúng giải đấu đang tổ chức. Ở màn hình của giải đấu, kéo xuống để tìm phần có biểu tượng đám mây và dòng Nhận kết quả qua Cloud Internet.", "Ảnh gợi ý: vị trí phần Nhận kết quả qua Cloud Internet trên màn hình Admin")
step(doc, 2, "Sao chép mã", "Trong phần này, nhấn nút Sao chép mã. Đây là mã để máy Thư ký gửi kết quả về đúng máy của bạn.", "Ảnh gợi ý: nút Sao chép mã")
step(doc, 3, "Gửi mã cho Thư ký", "Dán mã vừa sao chép vào tin nhắn và gửi cho người bấm điểm. Chỉ gửi cho đúng người được phân công bấm điểm của giải.", "Ảnh gợi ý: mã đã được sao chép và gửi cho Thư ký")
step(doc, 4, "Giữ màn hình đang mở", "Sau khi gửi mã, không cần bấm thêm nút nào. Giữ phần mềm mở và để máy có Internet. Khi sẵn sàng, màn hình sẽ hiện dòng Đang lắng nghe kết quả Cloud.", "Ảnh gợi ý: dòng Đang lắng nghe kết quả Cloud")

heading(doc, "Phần B Trên máy Thư ký")
para(doc, "Gửi phần này cho người đang bấm điểm. Người đó thực hiện các bước sau sau khi đã lưu xong kết quả trận đấu.")

step(doc, 5, "Mở phần Cloud", "Ở cuối màn hình Thư ký, nhấn nút có biểu tượng đám mây và chữ Cloud. Một cửa sổ nhỏ sẽ hiện ra.", "Ảnh gợi ý: nút Cloud ở màn hình Thư ký")
step(doc, 6, "Dán mã nhận kết quả", "Dán mã Admin đã gửi vào ô Danh sách máy nhận Cloud. Nếu chỉ gửi cho một máy Admin thì chỉ dán một mã.", "Ảnh gợi ý: ô dán Mã nhận Cloud")
step(doc, 7, "Kiểm tra rồi gửi", "Nhấn Kiểm tra Cloud. Nếu phần mềm báo kết nối được, nhấn Đồng bộ ngay để gửi các kết quả đã lưu cho Admin.", "Ảnh gợi ý: nút Kiểm tra Cloud và Đồng bộ ngay")

heading(doc, "Cách biết Admin đã nhận được kết quả")
para(doc, "Trên máy Admin, nhìn lại phần Nhận kết quả qua Cloud Internet. Nếu hiện dòng Đã nhận ... cập nhật kèm giờ nhận, nghĩa là kết quả đã về máy Admin.")
picture_space(doc, "Ảnh gợi ý: thông báo Đã nhận cập nhật trên máy Admin")
para(doc, "Sau đó, mở sơ đồ thi đấu và kiểm tra nhanh: đúng trận, đúng tỷ số và đúng người thắng. Nếu có điểm nào chưa đúng, dừng lại và hỏi người bấm điểm trước khi tiếp tục.")

heading(doc, "Nếu chưa nhận được kết quả")
items = [
    ("Máy Admin hiện Đang ngoại tuyến", "Kiểm tra lại mạng Internet của máy Admin. Khi mạng trở lại, giữ phần mềm mở và chờ nhận lại kết quả."),
    ("Máy Thư ký báo không gửi được", "Kiểm tra xem đã dán đủ mã Admin gửi hay chưa. Sau đó nhấn Kiểm tra Cloud rồi nhấn Đồng bộ ngay một lần nữa."),
    ("Vẫn không được", "Yêu cầu Thư ký xuất file kết quả JSON hoặc Excel và gửi trực tiếp cho Admin để làm bản dự phòng."),
]
for label, text in items:
    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(5)
    p.paragraph_format.line_spacing = 1.12
    run_style(p.add_run(label + ": "), bold=True)
    run_style(p.add_run(text))

heading(doc, "Ghi nhớ")
para(doc, "Mỗi lần nhận kết quả, Admin nên kiểm tra lại trước khi công bố hoặc chuyển sang trận tiếp theo. Mã nhận kết quả chỉ nên gửi cho người được giao bấm điểm.")

footer = section.footer.paragraphs[0]
footer.alignment = WD_ALIGN_PARAGRAPH.CENTER
run_style(footer.add_run("Hướng dẫn nhận kết quả qua Cloud Internet"), size=8, color="64748B")

doc.core_properties.title = "Nhận kết quả qua Cloud Internet"
doc.core_properties.author = "K Sport"
doc.save(OUT)
print(OUT)
