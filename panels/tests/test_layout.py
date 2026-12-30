from layout import panel_order, without_repeats

TOP_RIGHT, TOP_LEFT = [500, 0, 1000, 400], [0, 0, 480, 400]
BOTTOM = [0, 420, 1000, 900]


def test_a_manga_page_goes_right_to_left_then_down():
    assert panel_order([BOTTOM, TOP_LEFT, TOP_RIGHT]) == [TOP_RIGHT, TOP_LEFT, BOTTOM]


def test_a_comic_page_goes_left_to_right_then_down():
    order = panel_order([BOTTOM, TOP_RIGHT, TOP_LEFT], right_to_left=False)
    assert order == [TOP_LEFT, TOP_RIGHT, BOTTOM]


def test_a_tall_panel_goes_before_the_column_beside_it():
    tall, upper, lower = [600, 0, 1000, 900], [0, 0, 580, 440], [0, 460, 580, 900]
    assert panel_order([lower, upper, tall]) == [tall, upper, lower]


def test_leaning_borders_may_overlap():
    above, below = [0, 0, 1000, 420], [0, 390, 1000, 800]
    assert panel_order([below, above]) == [above, below]


def test_twin_boxes_survive_a_mirror():
    assert len(panel_order([TOP_LEFT, TOP_LEFT], right_to_left=False)) == 2


def test_a_panel_seen_twice_is_kept_once():
    assert without_repeats([TOP_RIGHT, [510, 10, 990, 390], BOTTOM]) == [BOTTOM, TOP_RIGHT]
