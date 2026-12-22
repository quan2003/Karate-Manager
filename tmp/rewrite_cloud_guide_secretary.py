from docx import Document
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

OUT = r"D:\Boc_tham_karate\docs\HUONG_DAN_THU_KY_GUI_KET_QUA_QUA_CLOUD.docx"


def set_run(run, size=11, bold=False, color=None):
    run.font.name = "Aptos"
    run._element.rPr.rFonts.set(qn("w:ascii"), "Aptos")
    run._element.rPr.rFonts.set(qn("w:hAnsi"), "Aptos")
    run.font.size = Pt(size)
    run.bold = bold
    if color:
        run.font.color.rgb = RGBColor.from_string(color)


def shade(cell, color):
    props = cell._tc.get_or_add_tcPr()
    tag = OxmlElement("w:shd")
    tag.set(qn("w:fill"), color)
    props.append(tag)


def border(cell):
    props = cell._tc.get_or_add_tcPr()
    tags = OxmlElement("w:tcBorders")
    for side in ("top", "left", "bottom", "right"):
        edge = OxmlElement("w:" + side)
        edge.set(qn("w:val"), "single")
        edge.set(qn("w:sz"), "8")
        edge.set(qn("w:color"), "B8C5D6")
        tags.append(edge)
    props.append(tags)


def padding(cell):
    props = cell._tc.get_or_add_tcPr()
    tags = OxmlElement("w:tcMar")
    for side in ("top", "start", "bottom", "end"):
        edge = OxmlElement("w:" + side)
        edge.set(qn("w:w"), "150")
        edge.set(qn("w:type"), "dxa")
        tags.append(edge)
    props.append(tags)


def add_text(doc, text, size=11, bold=False, color=None, align=None, after=6):
    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(after)
    p.paragraph_format.line_spacing = 1.15
    if align is not None:
        p.alignment = align
    set_run(p.add_run(text), size, bold, color)
    return p


def add_heading(doc, text):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(12)
    p.paragraph_format.space_after = Pt(7)
    set_run(p.add_run(text), 15, True)
    return p


def image_slot(doc, caption):
    table = doc.add_table(rows=1, cols=1)
    cell = table.cell(0, 0)
    shade(cell, "F4F7FB")
    border(cell)
    padding(cell)
    cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
    p = cell.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_before = Pt(22)
    p.paragraph_format.space_after = Pt(22)
    set_run(p.add_run("CHÈN ẢNH Ở ĐÂY\n"), 11, True, "5B6B7C")
    set_run(p.add_run(caption), 10, False, "5B6B7C")
    add_text(doc, "", after=3)


def add_step(doc, num, title, instruction, photo_hint):
    table = doc.add_table(rows=1, cols=2)
    table.autofit = False
    left, right = table.rows[0].cells
    left.width = Cm(0.9)
    right.width = Cm(15.7)
    for cell in (left, right):
        border(cell)
        padding(cell)
        cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.TOP
    shade(left, "1D4ED8")
    p = left.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_run(p.add_run(str(num)), 12, True, "FFFFFF")
    p = right.paragraphs[0]
    p.paragraph_format.space_after = Pt(3)
    set_run(p.add_run(title), 11.5, True)
    p = right.add_paragraph()
    p.paragraph_format.space_after = Pt(0)
    p.paragraph_format.line_spacing = 1.12
    set_run(p.add_run(instruction), 10.5)
    add_text(doc, "", after=3)
    image_slot(doc, photo_hint)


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
set_run(title.add_run("Gửi kết quả qua Cloud Internet"), 22, True)
add_text(doc, "Dành cho Thư ký bấm điểm", 12, False, "475569", WD_ALIGN_PARAGRAPH.CENTER, 18)

add_text(doc, "Hướng dẫn này chỉ dành cho Thư ký. Bạn sẽ bắt đầu bằng việc mở file .kmatch, sau đó bấm và lưu kết quả trận đấu, rồi gửi kết quả cho Admin qua Internet. Các khung CHÈN ẢNH Ở ĐÂY được để trống để bạn tự thêm ảnh màn hình.")

add_heading(doc, "Trước khi gửi")
for text in (
    "Máy tính có kết nối Internet.",
    "Bạn đã nhận file chấm điểm .kmatch từ Admin.",
    "Bạn đã nhận Mã nhận Cloud từ Admin. Nếu chưa có mã, hãy hỏi Admin trước khi làm tiếp.",
):
    p = doc.add_paragraph(style="List Bullet")
    p.paragraph_format.space_after = Pt(3)
    set_run(p.add_run(text))

add_heading(doc, "Các bước thực hiện")
add_step(doc, 1, "Click đúp vào file .kmatch", "Tìm file .kmatch Admin đã gửi. Click đúp chuột trái vào file đó. Phần mềm sẽ tự mở file ở màn hình Thư ký.", "Ảnh gợi ý: file .kmatch trong thư mục và thao tác click đúp")
add_step(doc, 2, "Nếu file chưa tự mở", "Mở phần mềm, chọn Thư ký, rồi nhấn nút Mở file .kmatch. Chọn đúng file Admin đã gửi cho bạn.", "Ảnh gợi ý: nút Mở file .kmatch trong phần mềm")
add_step(doc, 3, "Kiểm tra tên giải đấu", "Sau khi mở file, kiểm tra tên giải đấu hiển thị trên màn hình. Nếu không đúng giải, dừng lại và chọn lại đúng file.", "Ảnh gợi ý: tên giải đấu sau khi mở file")
add_step(doc, 4, "Kiểm tra trạng thái bấm điểm", "Nhìn phần thông báo trên màn hình. Nếu hiện Bấm điểm đang được bật, bạn có thể chọn trận để bấm điểm. Nếu hiện Bấm điểm đang TẮT, hãy liên hệ Admin.", "Ảnh gợi ý: trạng thái Bấm điểm đang được bật")
add_step(doc, 5, "Bấm và lưu kết quả trận", "Chọn hạng mục, sau đó nhấn vào đúng trận để mở bảng điểm. Nhập điểm theo quyết định của trọng tài và lưu kết quả trận trước khi gửi.", "Ảnh gợi ý: sơ đồ thi đấu và bảng điểm")
add_step(doc, 6, "Mở phần Cloud", "Ở góc trên của màn hình Thư ký, tìm nút có hình đám mây và chữ Cloud. Nhấn vào nút đó.", "Ảnh gợi ý: nút Cloud trên màn hình Thư ký")
add_step(doc, 7, "Dán mã Admin gửi", "Một cửa sổ nhỏ sẽ mở ra. Trong ô Danh sách máy nhận Cloud, dán nguyên mã Admin đã gửi cho bạn. Không thêm khoảng trắng hoặc sửa bất kỳ ký tự nào.", "Ảnh gợi ý: ô Danh sách máy nhận Cloud")
add_step(doc, 8, "Kiểm tra rồi gửi", "Nhấn nút Kiểm tra Cloud. Nếu có thông báo kết nối thành công, nhấn Đồng bộ ngay để gửi các kết quả bạn đã lưu. Không đóng phần mềm trong lúc đang gửi.", "Ảnh gợi ý: nút Kiểm tra Cloud và Đồng bộ ngay")
add_step(doc, 9, "Báo Admin kiểm tra", "Sau khi gửi xong, nhắn Admin rằng bạn đã gửi kết quả. Admin sẽ kiểm tra tỷ số và người thắng trên máy chính.", "Ảnh gợi ý: trạng thái đã gửi xong hoặc thông báo gửi thành công")

add_heading(doc, "Sau mỗi trận")
add_text(doc, "Bạn nên làm theo thứ tự này: mở file .kmatch, chọn đúng trận, bấm điểm, kiểm tra lại, lưu kết quả, rồi nhấn Đồng bộ ngay. Làm như vậy giúp Admin nhận kết quả sớm và hạn chế nhầm lẫn.")

add_heading(doc, "Nếu không gửi được")
problems = [
    ("Không có Internet", "Kiểm tra lại Wi Fi hoặc dây mạng. Có Internet rồi hãy nhấn Kiểm tra Cloud lại."),
    ("Báo mã không đúng", "Xóa mã đang có, xin Admin gửi lại mã, rồi dán lại đầy đủ."),
    ("Nhấn gửi nhưng không thành công", "Đợi một lúc rồi nhấn Đồng bộ ngay lại. Nếu vẫn không được, báo Admin và xuất file JSON hoặc Excel để gửi trực tiếp."),
]
for label, detail in problems:
    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(5)
    p.paragraph_format.line_spacing = 1.12
    set_run(p.add_run(label + ": "), 11, True)
    set_run(p.add_run(detail), 11)

add_heading(doc, "Ghi nhớ")
add_text(doc, "Chỉ gửi kết quả sau khi trọng tài đã chốt. Nếu phát hiện bấm sai, sửa và lưu lại trước khi gửi. Khi chưa chắc chắn, hỏi Trưởng trọng tài hoặc Admin.")

footer = section.footer.paragraphs[0]
footer.alignment = WD_ALIGN_PARAGRAPH.CENTER
set_run(footer.add_run("Hướng dẫn Thư ký gửi kết quả qua Cloud Internet"), 8, False, "64748B")

doc.core_properties.title = "Gửi kết quả qua Cloud Internet"
doc.core_properties.author = "K Sport"
doc.save(OUT)
print(OUT)
